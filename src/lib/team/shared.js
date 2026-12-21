// Shared team-orchestration helpers — used by both runtimes:
//   src/lib/team/runtime.js      (web SSE path)
//   open-sse/acp/server.js       (Zed ACP path)
// Keeping addressing, context building and MCP assembly here means the two
// entry points can never drift apart on roster semantics.

import path from "node:path";
import {
  listBlackboard,
} from "../db/repos/teamRepo.js";
import { memoryMcpTarget } from "../mcp/memoryTarget.js";
import { teamMcpTarget } from "../mcp/teamTarget.js";
import { buildMcpProxyTargets } from "../mcp/proxyTargets.js";
import { isBuiltinMcpEnabled } from "../mcp/builtinMcp.js";

// Auto-wake bounds shared by both runtimes.
export const MAX_AUTO_WAKES_PER_MEMBER = 15;
export const MAX_TEAM_TURNS_PER_RUN = 100;
export const MAIL_INJECT_LIMIT = 10;
// Total token ceiling per orchestration run (sum of member turn usage).
// Env override: ACP_TEAM_TOKEN_BUDGET.
export const TEAM_RUN_TOKEN_BUDGET = Math.max(
  1_000,
  Number(process.env.ACP_TEAM_TOKEN_BUDGET) || 500_000,
);
// Ping-pong: this many consecutive auto-wakes alternating between the same
// two members stops the run. No-progress: a member woken this many times
// without authoring any non-auto blackboard entry stops being woken.
export const PING_PONG_WAKE_PAIRS = 4;
export const NO_PROGRESS_WAKE_LIMIT = 3;
const BOARD_DIGEST_ENTRIES = 5;
// Auto-posted turn results are titled "<name> turn result" — they don't
// count as meaningful progress for the no-progress detector.
const AUTO_POST_TITLE_RE = / turn result$/;

// ─── Addressing ─────────────────────────────────────────────────────

const MENTION_RE = /(?:^|[\s(])@([A-Za-z][A-Za-z0-9_-]*)/g;

export function memberByName(team, name) {
  const wanted = String(name || "").trim().toLowerCase();
  return (team.roster || []).find((m) => m.name.toLowerCase() === wanted) || null;
}

/**
 * Extract @mentions from user text. A token is skipped when followed by "("
 * (decorator/call style) or "/" (npm scope like @scope/pkg) — those are not
 * agent addresses. Member names containing dots cannot be mentioned; they
 * remain reachable as lead. Returns { members, unknown, leadMissing }.
 */
export function parseMentions(team, text) {
  const members = [];
  const unknown = [];
  const seen = new Set();
  let leadMissing = false;
  for (const match of String(text || "").matchAll(MENTION_RE)) {
    const token = match[1];
    const after = text[match.index + match[0].length];
    if (after === "(" || after === "/") continue;
    if (token.toLowerCase() === "lead") {
      if (!team.lead) {
        leadMissing = true;
        continue;
      }
      const lead = memberByName(team, team.lead);
      if (lead && !seen.has(lead.name)) {
        seen.add(lead.name);
        members.push(lead);
      }
      continue;
    }
    const member = memberByName(team, token);
    if (member) {
      if (!seen.has(member.name)) {
        seen.add(member.name);
        members.push(member);
      }
    } else if (!unknown.includes(token)) {
      unknown.push(token);
    }
  }
  return { members, unknown, leadMissing };
}

export function rosterLabel(team) {
  return (team.roster || []).map((m) => `@${m.name}`).join(", ");
}

// ─── Member context ─────────────────────────────────────────────────

export function memberKey(name) {
  return `team:${name}`;
}

export function memberModelSelector(member) {
  return member.model ? `${member.provider}/${member.model}` : member.provider;
}

/** Compact per-turn context: who you are, who else is here, recent board. */
export async function buildMemberContext(team, member) {
  const lines = [
    `[Team "${team.name}"] You are "${member.name}" (provider ${member.provider}).`,
    `Members: ${(team.roster || []).map((m) => `${m.name} (${m.provider})`).join(", ")}.`,
    team.lead ? `Lead: ${team.lead}.` : "No lead — the user dispatches directly.",
    "Coordinate through the acp-agenter-team MCP tools: team_post for shared findings, team_send for addressed mail, team_inbox to check mail, team_board to read the blackboard, team_done to close your assignments.",
  ];
  if (member.name === team.lead) {
    lines.push("You are the lead: decompose work and assign subtasks with team_delegate(agent, brief) — the assignee is woken automatically. Close the loop when their reports come back via mail/blackboard.");
  }
  if (member.rolePrompt) {
    lines.push(`Your role: ${member.rolePrompt}`);
  }
  if (Array.isArray(member.allowedPaths) && member.allowedPaths.length) {
    lines.push(`Your file scope: stay inside ${member.allowedPaths.join(", ")} unless the task says otherwise.`);
  }
  try {
    const recent = await listBlackboard({ teamId: team.id, limit: BOARD_DIGEST_ENTRIES });
    if (recent.length) {
      lines.push("Recent blackboard:");
      for (const e of recent) {
        lines.push(`- #${String(e.id).slice(0, 8)} [${e.kind}] ${e.author}${e.title ? ` — ${e.title}` : ""}: ${String(e.body).slice(0, 200)}`);
      }
    }
  } catch { /* board digest is best-effort */ }
  return lines.join("\n");
}

export function formatMailMessage(m) {
  const refs = Array.isArray(m.refs) && m.refs.length ? ` refs=${m.refs.join(",")}` : "";
  return `#${String(m.id).slice(0, 8)} ${m.kind} from ${m.fromAgent} → ${m.toAgent} (${m.createdAt})${refs}\n${m.body}`;
}

// ─── Run state / hardening ──────────────────────────────────────────

/** Per-run counters shared by both runtimes. */
export function createTeamRunState() {
  return {
    totalTurns: 0,
    autoWakes: new Map(),
    limitHit: false,
    tokensUsed: 0,
    // Directed (from→to) wake pairs for ping-pong detection.
    wakePairs: [],
  };
}

/** Sum usage tokens from a member turn result into the run budget. */
export function noteTeamUsage(state, usage) {
  if (!state || !usage) return;
  const tokens = Number(usage.prompt_tokens ?? usage.inputTokens ?? usage.input_tokens ?? 0)
    + Number(usage.completion_tokens ?? usage.outputTokens ?? usage.output_tokens ?? 0);
  if (Number.isFinite(tokens) && tokens > 0) state.tokensUsed += tokens;
}

export function teamBudgetExceeded(state) {
  return !!state && state.tokensUsed >= TEAM_RUN_TOKEN_BUDGET;
}

/**
 * Record an auto-wake (sender → woken). Returns a stop reason when the
 * wake looks degenerate: the same two members bouncing mail back and
 * forth. Resets are the caller's job — a human task turn clears nothing,
 * the pattern must simply break.
 */
export function noteAutoWake(state, fromAgent, toAgent) {
  if (!state) return null;
  state.wakePairs.push(`${fromAgent || "?"}>${toAgent || "?"}`);
  if (state.wakePairs.length > PING_PONG_WAKE_PAIRS * 2) {
    state.wakePairs.splice(0, state.wakePairs.length - PING_PONG_WAKE_PAIRS * 2);
  }
  const tail = state.wakePairs.slice(-PING_PONG_WAKE_PAIRS);
  if (tail.length < PING_PONG_WAKE_PAIRS) return null;
  // A↔B ping-pong: even-indexed pairs identical, odd-indexed identical,
  // and the two directions differ — phase-agnostic.
  const alternates = tail[0] === tail[2] && tail[1] === tail[3] && tail[0] !== tail[1];
  if (!alternates) return null;
  const [a, b] = tail[0].split(">");
  return `ping-pong detected: ${a} ↔ ${b} exchanged ${PING_PONG_WAKE_PAIRS} wakes without resolution`;
}

/**
 * Count a member's meaningful blackboard authorship — entries they wrote
 * themselves, excluding runtime auto-posts ("<name> turn result"). Used
 * by the no-progress detector: an agent that keeps getting woken but
 * never writes anything is probably stuck in a mail loop.
 */
export async function countMemberAuthoredEntries(team, memberName) {
  try {
    const entries = await listBlackboard({ teamId: team.id, author: memberName, limit: 200 });
    return entries.filter((e) => !AUTO_POST_TITLE_RE.test(String(e.title || ""))).length;
  } catch {
    return 0;
  }
}

/**
 * Per-member file scope (roster.allowedPaths): hard enforcement for
 * mutating actions in the web runtime. Returns true when every target
 * path resolves inside one of the member's allowed dirs (entries may be
 * absolute or cwd-relative). Members without allowedPaths are unscoped.
 */
export function memberPathAllowed(member, cwd, targetPaths) {
  const allowed = Array.isArray(member?.allowedPaths) ? member.allowedPaths.filter(Boolean) : [];
  if (!allowed.length) return true;
  if (!Array.isArray(targetPaths) || !targetPaths.length) return true;
  const roots = allowed.map((p) => path.resolve(cwd || process.cwd(), p));
  return targetPaths.every((p) => {
    const abs = path.resolve(cwd || process.cwd(), String(p));
    return roots.some((root) => {
      const rel = path.relative(root, abs);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  });
}

/** Actions that mutate the workspace — the ones path scope guards. */
export const MEMBER_SCOPED_ACTIONS = new Set(["edit", "move", "delete"]);

/**
 * MCP servers for a member child: memory + team (scoped to THIS member
 * name) + registry proxies. Caller-supplied servers (e.g. Zed's
 * clientMcpServers) are prepended by the caller and win name collisions.
 */
export async function memberMcpServers(team, member, cwd) {
  const list = [];
  const seen = new Set();
  const push = (t) => {
    if (t?.name && !seen.has(t.name)) {
      seen.add(t.name);
      list.push(t);
    }
  };
  try {
    if (await isBuiltinMcpEnabled("memory")) push(memoryMcpTarget({ projectRoot: cwd || null }));
  } catch { /* optional */ }
  try {
    if (await isBuiltinMcpEnabled("team")) push(teamMcpTarget({ teamId: team.id, agent: member.name }));
  } catch { /* optional */ }
  try {
    for (const t of await buildMcpProxyTargets()) push(t);
  } catch { /* optional */ }
  return list;
}
