// teamRepo — agent teams bound to ACP dialogues (orchestration, phase P0).
//
// A team is a named roster of ACP agents ({name, provider, model?, ...})
// sharing two stores: `teamBlackboard` (tagged work notes — the agent-facing
// shared context) and `teamInbox` (addressed mail between members). Durable
// project knowledge still belongs to projectMemory; the blackboard is
// operational and meant to be compacted.
//
// Content is secret-redacted on write, same trade-off as projectMemory:
// these rows are shared across providers and readable in the dashboard.

import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { redactSecrets } from "../../secretRedaction.js";

const MAX_ROSTER = 12;
const BLACKBOARD_KEEP = 200;
const MEMBER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BROADCAST = "all";

function now() {
  return new Date().toISOString();
}

function rowToTeam(row) {
  if (!row) return null;
  return {
    ...row,
    roster: parseJson(row.roster, []),
    plan: parseJson(row.plan, null),
  };
}

function rowToEntry(row) {
  if (!row) return null;
  return { ...row, refs: parseJson(row.refs, []), readBy: parseJson(row.readBy, []) };
}

function cleanText(value, max = 20000) {
  const text = redactSecrets(String(value ?? "").trim());
  return text.length > max ? text.slice(0, max) : text;
}

function cleanRefs(refs) {
  if (!Array.isArray(refs)) return null;
  const list = refs
    .filter((r) => typeof r === "string" && r.trim())
    .map((r) => redactSecrets(r.trim()))
    .slice(0, 50);
  return list.length ? stringifyJson(list) : null;
}

// ─── Teams ──────────────────────────────────────────────────────────

export async function getTeamById(id) {
  const db = await getAdapter();
  return rowToTeam(db.get("SELECT * FROM teams WHERE id = ?", [id]));
}

export async function getTeamByDialogueId(dialogueId) {
  if (!dialogueId) return null;
  const db = await getAdapter();
  return rowToTeam(db.get("SELECT * FROM teams WHERE dialogueId = ?", [dialogueId]));
}

/**
 * Create or replace the team bound to a dialogue. roster members:
 * { name, provider, model?, rolePrompt?, allowedPaths? }.
 */
export async function upsertTeam({ dialogueId, name, lead = null, roster = [], plan = null }) {
  if (!dialogueId) throw new Error("upsertTeam requires dialogueId");
  if (!Array.isArray(roster) || roster.length === 0) {
    throw new Error("team roster must be a non-empty array");
  }
  if (roster.length > MAX_ROSTER) {
    throw new Error(`team roster is limited to ${MAX_ROSTER} members`);
  }
  const members = [];
  const seen = new Set();
  for (const raw of roster) {
    const memberName = String(raw?.name || "").trim();
    const provider = String(raw?.provider || "").trim();
    if (!MEMBER_NAME_RE.test(memberName)) {
      throw new Error(`invalid member name: ${memberName || "(empty)"}`);
    }
    if (!provider) throw new Error(`member ${memberName} requires a provider`);
    if (seen.has(memberName)) throw new Error(`duplicate member name: ${memberName}`);
    seen.add(memberName);
    members.push({
      name: memberName,
      provider,
      ...(raw.model ? { model: String(raw.model) } : {}),
      ...(raw.rolePrompt ? { rolePrompt: cleanText(raw.rolePrompt, 8000) } : {}),
      ...(Array.isArray(raw.allowedPaths) && raw.allowedPaths.length
        ? { allowedPaths: raw.allowedPaths.filter((p) => typeof p === "string" && p.trim()).slice(0, 100) }
        : {}),
    });
  }
  const leadName = lead == null || lead === "" ? null : String(lead).trim();
  if (leadName && !seen.has(leadName)) {
    throw new Error(`lead "${leadName}" is not a roster member`);
  }

  const db = await getAdapter();
  const ts = now();
  const existing = db.get("SELECT id, createdAt FROM teams WHERE dialogueId = ?", [dialogueId]);
  const id = existing?.id || randomUUID();
  const teamName = cleanText(name || "team", 120) || "team";
  db.run(
    `INSERT INTO teams(id, dialogueId, name, lead, roster, plan, createdAt, updatedAt)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, lead=excluded.lead,
       roster=excluded.roster, plan=excluded.plan, updatedAt=excluded.updatedAt`,
    [id, dialogueId, teamName, leadName, stringifyJson(members),
     plan == null ? null : stringifyJson(plan), existing?.createdAt || ts, ts],
  );
  return getTeamById(id);
}

export async function deleteTeam(id) {
  const db = await getAdapter();
  db.run("DELETE FROM teamBlackboard WHERE teamId = ?", [id]);
  db.run("DELETE FROM teamInbox WHERE teamId = ?", [id]);
  db.run("DELETE FROM teamPlanSteps WHERE teamId = ?", [id]);
  db.run("DELETE FROM teams WHERE id = ?", [id]);
}

/**
 * Which roster member does a live child session belong to? Matches by
 * provider, preferring an exact model match when the member pins one.
 * Returns the member name, or the provider id as a fallback label, or null
 * when there is no roster at all.
 */
export function resolveTeamAgent(team, { provider = null, model = null } = {}) {
  const roster = Array.isArray(team?.roster) ? team.roster : [];
  if (!roster.length) return null;
  const byProvider = roster.filter((m) => m.provider === provider);
  if (byProvider.length === 1) return byProvider[0].name;
  if (byProvider.length > 1 && model) {
    const exact = byProvider.find((m) => m.model === model);
    if (exact) return exact.name;
  }
  return byProvider[0]?.name || provider || null;
}

// ─── Blackboard ─────────────────────────────────────────────────────

export async function addBlackboardEntry({ teamId, author, kind = "note", title = "", body, refs = null, status = "open", expiresAt = null }) {
  const cleanBody = cleanText(body);
  if (!teamId || !author || !cleanBody) {
    throw new Error("addBlackboardEntry requires teamId, author and non-empty body");
  }
  const db = await getAdapter();
  const id = randomUUID();
  const ts = now();
  db.run(
    `INSERT INTO teamBlackboard(id, teamId, author, kind, title, body, refs, status, createdAt, expiresAt)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [id, teamId, author, String(kind || "note"), cleanText(title, 300), cleanBody,
     cleanRefs(refs), status, ts, expiresAt],
  );
  // Self-maintaining compaction: keep the newest BLACKBOARD_KEEP per team.
  // Operational context, not an archive — durable facts live in projectMemory.
  db.run(
    `DELETE FROM teamBlackboard WHERE teamId = ? AND id NOT IN (
       SELECT id FROM teamBlackboard WHERE teamId = ?
       ORDER BY createdAt DESC, id DESC LIMIT ?)`,
    [teamId, teamId, BLACKBOARD_KEEP],
  );
  return rowToEntry(db.get("SELECT * FROM teamBlackboard WHERE id = ?", [id]));
}

export async function listBlackboard({ teamId, author = null, kind = null, limit = 50, offset = 0 } = {}) {
  const db = await getAdapter();
  const where = ["teamId = ?"];
  const params = [teamId];
  if (author) { where.push("author = ?"); params.push(author); }
  if (kind) { where.push("kind = ?"); params.push(kind); }
  const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
  const off = Math.max(0, Number(offset) || 0);
  const rows = db.all(
    `SELECT * FROM teamBlackboard WHERE ${where.join(" AND ")}
     ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, lim, off],
  );
  return rows.map(rowToEntry);
}

/** Cheap lexical search over blackboard title+body (vector search can layer on later). */
export async function searchBlackboard({ teamId, q, limit = 20 } = {}) {
  const needle = String(q || "").trim();
  if (!needle) return [];
  const db = await getAdapter();
  const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = db.all(
    `SELECT * FROM teamBlackboard
     WHERE teamId = ? AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
     ORDER BY createdAt DESC LIMIT ?`,
    [teamId, like, like, Math.min(Math.max(1, Number(limit) || 20), 100)],
  );
  return rows.map(rowToEntry);
}

// ─── Inbox ──────────────────────────────────────────────────────────

export async function addInboxMessage({ teamId, toAgent, fromAgent, kind = "message", body, refs = null }) {
  const cleanBody = cleanText(body);
  const to = String(toAgent || "").trim();
  if (!teamId || !to || !fromAgent || !cleanBody) {
    throw new Error("addInboxMessage requires teamId, toAgent, fromAgent and non-empty body");
  }
  const db = await getAdapter();
  const id = randomUUID();
  const ts = now();
  db.run(
    `INSERT INTO teamInbox(id, teamId, toAgent, fromAgent, kind, body, refs, status, createdAt)
     VALUES(?,?,?,?,?,?,?, 'pending', ?)`,
    [id, teamId, to, fromAgent, String(kind || "message"), cleanBody, cleanRefs(refs), ts],
  );
  return rowToEntry(db.get("SELECT * FROM teamInbox WHERE id = ?", [id]));
}

/**
 * Pending mail visible to an agent: addressed to it plus broadcasts it has
 * not read yet. Broadcast rows stay pending until every roster member has
 * read them (tracked in readBy), so one early reader cannot swallow them
 * for the rest of the team.
 */
export async function listPendingInbox({ teamId, agent, limit = 50 } = {}) {
  const db = await getAdapter();
  const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
  const rows = db.all(
    `SELECT * FROM teamInbox
     WHERE teamId = ? AND status = 'pending' AND (toAgent = ? OR toAgent = ?)
     ORDER BY createdAt ASC LIMIT ?`,
    [teamId, agent, BROADCAST, lim * 4],
  );
  return rows
    .map(rowToEntry)
    .filter((m) => m.toAgent !== BROADCAST || !m.readBy.includes(agent))
    .slice(0, lim);
}

/**
 * Mark an agent's pending mail as read. Direct mail flips to 'read'; a
 * broadcast only flips once `members` (all roster names) have read it —
 * pass the roster so the repo can tell when the last reader arrived.
 */
export async function markInboxRead({ teamId, agent, ids = null, members = null } = {}) {
  const db = await getAdapter();
  const ts = now();
  const scope = Array.isArray(ids) && ids.length ? ` AND id IN (${ids.map(() => "?").join(",")})` : "";
  const scopeParams = Array.isArray(ids) && ids.length ? ids : [];
  const rows = db.all(
    `SELECT * FROM teamInbox
     WHERE teamId = ? AND status = 'pending' AND (toAgent = ? OR toAgent = ?)${scope}`,
    [teamId, agent, BROADCAST, ...scopeParams],
  );
  for (const row of rows) {
    if (row.toAgent === BROADCAST) {
      const readBy = new Set(parseJson(row.readBy, []));
      readBy.add(agent);
      const everyone = Array.isArray(members) && members.length > 0 && members.every((m) => readBy.has(m));
      db.run(
        `UPDATE teamInbox SET readBy = ?, status = ?, readAt = ? WHERE id = ?`,
        [stringifyJson([...readBy]), everyone ? "read" : "pending", everyone ? ts : null, row.id],
      );
    } else {
      db.run(
        `UPDATE teamInbox SET status = 'read', readAt = ? WHERE id = ?`,
        [ts, row.id],
      );
    }
  }
}

/** Per-recipient pending counts — used by team_status. */
export async function inboxPendingCounts({ teamId } = {}) {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT toAgent, COUNT(*) AS n FROM teamInbox
     WHERE teamId = ? AND status = 'pending' GROUP BY toAgent`,
    [teamId],
  );
  return Object.fromEntries(rows.map((r) => [r.toAgent, Number(r.n) || 0]));
}

export async function getTeamStats({ teamId } = {}) {
  const db = await getAdapter();
  const blackboard = db.get("SELECT COUNT(*) AS n FROM teamBlackboard WHERE teamId = ?", [teamId]);
  return {
    blackboardEntries: Number(blackboard?.n) || 0,
    inboxPending: await inboxPendingCounts({ teamId }),
  };
}

// ─── Plan steps ─────────────────────────────────────────────────────
// Created by team_delegate (lead) — the runtime wakes the assignee through
// a kind='task' inbox message, so a step row and its mail always pair up.

const PLAN_STEP_STATUSES = new Set(["assigned", "active", "done", "blocked", "cancelled"]);

function rowToPlanStep(row) {
  if (!row) return null;
  return { ...row, deps: parseJson(row.deps, []) };
}

export async function addPlanStep({ teamId, agent, brief, deps = null, createdBy }) {
  const cleanBrief = cleanText(brief);
  if (!teamId || !agent || !cleanBrief || !createdBy) {
    throw new Error("addPlanStep requires teamId, agent, brief and createdBy");
  }
  const depList = Array.isArray(deps)
    ? deps.filter((d) => typeof d === "string" && d.trim()).map((d) => d.trim()).slice(0, 20)
    : [];
  const db = await getAdapter();
  const id = randomUUID();
  const ts = now();
  db.run(
    `INSERT INTO teamPlanSteps(id, teamId, agent, brief, deps, status, createdBy, createdAt, updatedAt)
     VALUES(?,?,?,?,?, 'assigned', ?,?,?)`,
    [id, teamId, agent, cleanBrief, depList.length ? stringifyJson(depList) : null, createdBy, ts, ts],
  );
  return rowToPlanStep(db.get("SELECT * FROM teamPlanSteps WHERE id = ?", [id]));
}

export async function listPlanSteps({ teamId, status = null } = {}) {
  const db = await getAdapter();
  const where = ["teamId = ?"];
  const params = [teamId];
  if (status) { where.push("status = ?"); params.push(status); }
  const rows = db.all(
    `SELECT * FROM teamPlanSteps WHERE ${where.join(" AND ")}
     ORDER BY createdAt ASC, id ASC LIMIT 500`,
    params,
  );
  return rows.map(rowToPlanStep);
}

export async function updatePlanStepStatus({ teamId, id, status, agent = null }) {
  if (!PLAN_STEP_STATUSES.has(status)) {
    throw new Error(`invalid plan step status: ${status}`);
  }
  const db = await getAdapter();
  const sets = ["status = ?", "updatedAt = ?"];
  const params = [status, now()];
  if (agent) { sets.push("agent = ?"); params.push(agent); }
  params.push(id, teamId);
  const res = db.run(
    `UPDATE teamPlanSteps SET ${sets.join(", ")} WHERE id = ? AND teamId = ?`,
    params,
  );
  return res.changes > 0 ? rowToPlanStep(db.get("SELECT * FROM teamPlanSteps WHERE id = ?", [id])) : null;
}

/** Mark every open step assigned to `agent` as done — team_done semantics. */
export async function completePlanStepsForAgent({ teamId, agent } = {}) {
  const db = await getAdapter();
  const ts = now();
  const res = db.run(
    `UPDATE teamPlanSteps SET status = 'done', updatedAt = ?
     WHERE teamId = ? AND agent = ? AND status IN ('assigned','active')`,
    [ts, teamId, agent],
  );
  return res.changes || 0;
}
