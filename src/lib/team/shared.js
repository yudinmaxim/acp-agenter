// Shared team-orchestration helpers — used by both runtimes:
//   src/lib/team/runtime.js      (web SSE path)
//   open-sse/acp/server.js       (Zed ACP path)
// Keeping addressing, context building and MCP assembly here means the two
// entry points can never drift apart on roster semantics.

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
const BOARD_DIGEST_ENTRIES = 5;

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
