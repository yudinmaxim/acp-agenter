// acp-agenter-team — built-in MCP server exposing a dialogue's agent team.
//
// Transport mirrors the memory MCP: streamable-HTTP-shaped JSON-RPC answered
// in-process at /api/mcp-proxy/team. The team and the calling agent are
// resolved from the `team`/`agent` query params baked into the mcpServers URL
// at session/new time — authorship is server-side, never agent-supplied.
//
// Tools are the P0+P3 surface: blackboard posts, addressed mail, status,
// lead delegation (team_delegate/team_assign → plan step + task mail) and
// team_done. File claims arrive with the parallel-edit phase.

import {
  getTeamById,
  addBlackboardEntry,
  listBlackboard,
  searchBlackboard,
  addInboxMessage,
  listPendingInbox,
  markInboxRead,
  getTeamStats,
  addPlanStep,
  listPlanSteps,
  updatePlanStepStatus,
  completePlanStepsForAgent,
} from "../db/repos/teamRepo.js";

export const TEAM_MCP_SERVER_NAME = "acp-agenter-team";
export const TEAM_MCP_PROTOCOL_VERSION = "2025-06-18";

const MAX_RESULT_CHARS = 8000;
const INBOX_DEFAULT_LIMIT = 20;
const BOARD_DEFAULT_LIMIT = 10;
const SEARCH_DEFAULT_LIMIT = 8;

const BOARD_KINDS = new Set(["plan", "status", "question", "answer", "artifact", "decision", "note"]);
const INBOX_KINDS = new Set(["message", "request", "answer", "task"]);
const BROADCAST_ALIASES = new Set(["all", "team", "broadcast", "everyone"]);

function textResult(text, isError = false) {
  return {
    content: [{ type: "text", text: String(text).slice(0, MAX_RESULT_CHARS) }],
    isError,
  };
}

function jsonResult(obj) {
  return textResult(JSON.stringify(obj, null, 2));
}

const TOOLS = [
  {
    name: "team_post",
    description:
      "Post a note to the team's shared blackboard — the working context every member reads. " +
      "Use for plans, status, findings, questions and answers. kind: plan|status|question|answer|artifact|decision|note (default note). " +
      "Durable project facts belong to memory_remember, not here.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...BOARD_KINDS], description: "Entry kind (default 'note')." },
        title: { type: "string", description: "Short label (max ~200 chars)." },
        body: { type: "string", description: "The note itself — concise, agent-oriented." },
        refs: { type: "array", items: { type: "string" }, description: "Related file paths or blackboard entry ids." },
      },
      required: ["body"],
    },
  },
  {
    name: "team_inbox",
    description:
      "Read your pending team mail (messages addressed to you plus broadcasts) and mark it read. " +
      "Call before starting a new piece of work and after finishing a cycle.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max messages (default 20)." },
      },
    },
  },
  {
    name: "team_send",
    description:
      "Send a message to a teammate ('to' = member name, 'lead', or 'all' for broadcast). " +
      "kind: message|request|answer — use 'request' when you need something back, 'answer' to reply to a request.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient member name, 'lead', or 'all'." },
        kind: { type: "string", enum: [...INBOX_KINDS], description: "Default 'message'." },
        body: { type: "string", description: "Message text." },
        refs: { type: "array", items: { type: "string" }, description: "Related file paths or entry ids." },
      },
      required: ["to", "body"],
    },
  },
  {
    name: "team_delegate",
    description:
      "LEAD ONLY: assign a subtask to a teammate. Creates a plan step and sends the " +
      "assignee a 'task' mail — the runtime wakes them automatically after the " +
      "current turn. 'agent' = roster member name, 'brief' = self-contained task " +
      "description (they see only this plus the blackboard, not your transcript), " +
      "'deps' = optional list of step/agent names this depends on.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Roster member name (or provider id)." },
        brief: { type: "string", description: "Self-contained task brief for the assignee." },
        deps: { type: "array", items: { type: "string" }, description: "Optional dependencies (step ids or names)." },
      },
      required: ["agent", "brief"],
    },
  },
  {
    name: "team_assign",
    description: "Alias of team_delegate — same lead-only task assignment.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        brief: { type: "string" },
        deps: { type: "array", items: { type: "string" } },
      },
      required: ["agent", "brief"],
    },
  },
  {
    name: "team_done",
    description:
      "Signal that your assigned work is finished. Marks your open plan steps done " +
      "and posts a status note to the blackboard. 'summary' is a one-paragraph " +
      "result for the team; 'stepId' optionally closes one specific step.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "What was accomplished (posted to blackboard)." },
        stepId: { type: "string", description: "Optional specific plan step id to close." },
      },
    },
  },
  {
    name: "team_status",
    description:
      "Team overview: roster, lead, blackboard size and pending-mail counts per member.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "team_board",
    description:
      "Read recent blackboard entries — filter by author or kind, or search by text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional text search over title+body." },
        author: { type: "string", description: "Optional author filter." },
        kind: { type: "string", description: "Optional kind filter." },
        limit: { type: "number", description: "Max entries (default 10)." },
      },
    },
  },
];

/** Resolve the calling agent against the roster: name or provider both match. */
function resolveCaller(team, agent) {
  const roster = Array.isArray(team?.roster) ? team.roster : [];
  const wanted = String(agent || "").trim();
  // Exact name wins: a member name may also be another member's provider id.
  return roster.find((m) => m.name === wanted)
    || roster.find((m) => m.provider === wanted)
    || null;
}

/** Resolve a `to` address to a stored toAgent value ('all' or a member name). */
function resolveRecipient(team, to) {
  const wanted = String(to || "").trim();
  if (BROADCAST_ALIASES.has(wanted.toLowerCase())) return { to: "all" };
  if (wanted === "lead") {
    if (!team.lead) return { error: "team has no lead" };
    return { to: team.lead };
  }
  const member = (team.roster || []).find((m) => m.name === wanted)
    || (team.roster || []).find((m) => m.provider === wanted);
  if (!member) return { error: `unknown recipient "${wanted}" — use a roster member name, 'lead', or 'all'` };
  return { to: member.name };
}

function formatBoardEntry(e) {
  const refs = Array.isArray(e.refs) && e.refs.length ? ` refs=${e.refs.join(",")}` : "";
  return `#${String(e.id).slice(0, 8)} [${e.kind}] ${e.author}${e.title ? ` — ${e.title}` : ""} (${e.createdAt})${refs}\n${e.body}`;
}

function formatInboxMessage(m) {
  const refs = Array.isArray(m.refs) && m.refs.length ? ` refs=${m.refs.join(",")}` : "";
  return `#${String(m.id).slice(0, 8)} ${m.kind} from ${m.fromAgent} → ${m.toAgent} (${m.createdAt})${refs}\n${m.body}`;
}

async function callTool(name, args = {}, ctx) {
  const { team, agent } = ctx;
  const caller = resolveCaller(team, agent);
  if (!caller) {
    return textResult(`team agent "${agent}" is not a roster member — team tools are unavailable`, true);
  }
  const author = caller.name;
  try {
    switch (name) {
      case "team_post": {
        const kind = BOARD_KINDS.has(args.kind) ? args.kind : "note";
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!body) return textResult("team_post requires a non-empty 'body'", true);
        const entry = await addBlackboardEntry({
          teamId: team.id,
          author,
          kind,
          title: typeof args.title === "string" ? args.title : "",
          body,
          refs: args.refs,
        });
        return jsonResult({ ok: true, id: entry.id, kind, author });
      }

      case "team_inbox": {
        const messages = await listPendingInbox({ teamId: team.id, agent: author, limit: args.limit ?? INBOX_DEFAULT_LIMIT });
        if (messages.length) {
          await markInboxRead({
            teamId: team.id,
            agent: author,
            ids: messages.map((m) => m.id),
            members: (team.roster || []).map((m) => m.name),
          });
        }
        if (!messages.length) return textResult("No pending team mail.");
        return textResult(messages.map(formatInboxMessage).join("\n\n---\n\n"));
      }

      case "team_send": {
        const resolved = resolveRecipient(team, args.to);
        if (resolved.error) return textResult(resolved.error, true);
        const kind = INBOX_KINDS.has(args.kind) ? args.kind : "message";
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!body) return textResult("team_send requires a non-empty 'body'", true);
        const msg = await addInboxMessage({
          teamId: team.id,
          toAgent: resolved.to,
          fromAgent: author,
          kind,
          body,
          refs: args.refs,
        });
        return jsonResult({ ok: true, id: msg.id, to: resolved.to, kind });
      }

      case "team_board": {
        const limit = args.limit ?? BOARD_DEFAULT_LIMIT;
        const q = typeof args.query === "string" ? args.query.trim() : "";
        const entries = q
          ? await searchBlackboard({ teamId: team.id, q, limit })
          : await listBlackboard({ teamId: team.id, author: args.author || null, kind: args.kind || null, limit });
        if (!entries.length) return textResult("Blackboard is empty.");
        return textResult(entries.map(formatBoardEntry).join("\n\n---\n\n"));
      }

      case "team_delegate":
      case "team_assign": {
        // Delegation is the lead's job — without a lead the user dispatches
        // directly via @mentions, so members get a pointer instead.
        if (!team.lead || author !== team.lead) {
          return textResult(
            `team_delegate is lead-only — ask ${team.lead || "the user"} to assign work, or use team_send kind='request'`,
            true,
          );
        }
        const wanted = String(args.agent || "").trim();
        const assignee = (team.roster || []).find((m) => m.name === wanted || m.provider === wanted);
        if (!assignee) {
          return textResult(`unknown assignee "${wanted}" — use a roster member name (${(team.roster || []).map((m) => m.name).join(", ")})`, true);
        }
        if (assignee.name === author) {
          return textResult("cannot delegate to yourself — do the work or delegate to a teammate", true);
        }
        const brief = typeof args.brief === "string" ? args.brief.trim() : "";
        if (!brief) return textResult("team_delegate requires a non-empty 'brief'", true);
        const step = await addPlanStep({
          teamId: team.id,
          agent: assignee.name,
          brief,
          deps: args.deps,
          createdBy: author,
        });
        const depNote = Array.isArray(step.deps) && step.deps.length ? `\nDependencies: ${step.deps.join(", ")}` : "";
        const msg = await addInboxMessage({
          teamId: team.id,
          toAgent: assignee.name,
          fromAgent: author,
          kind: "task",
          body: `[Plan step ${String(step.id).slice(0, 8)}] ${brief}${depNote}\n\nWhen done call team_done with a summary.`,
        });
        return jsonResult({ ok: true, stepId: step.id, to: assignee.name, mailId: msg.id });
      }

      case "team_done": {
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        let closed = 0;
        if (args.stepId) {
          const wanted = String(args.stepId).trim();
          const steps = await listPlanSteps({ teamId: team.id });
          const matches = steps.filter((s) => s.id === wanted || s.id.startsWith(wanted));
          if (matches.length === 0) return textResult(`plan step not found: ${args.stepId}`, true);
          if (matches.length > 1) {
            return textResult(
              `plan step id "${wanted}" is ambiguous (${matches.map((s) => String(s.id).slice(0, 8)).join(", ")}) — pass a longer id`,
              true,
            );
          }
          const step = matches[0];
          if (step.agent !== author && author !== team.lead) {
            return textResult(`plan step ${String(step.id).slice(0, 8)} belongs to ${step.agent} — only they or the lead can close it`, true);
          }
          await updatePlanStepStatus({ teamId: team.id, id: step.id, status: "done" });
          closed = 1;
        } else {
          closed = await completePlanStepsForAgent({ teamId: team.id, agent: author });
        }
        if (summary) {
          await addBlackboardEntry({
            teamId: team.id,
            author,
            kind: "status",
            title: `${author} done`,
            body: summary,
          });
        }
        return jsonResult({ ok: true, closedSteps: closed });
      }

      case "team_status": {
        const stats = await getTeamStats({ teamId: team.id });
        const steps = await listPlanSteps({ teamId: team.id });
        const open = steps.filter((s) => s.status !== "done" && s.status !== "cancelled");
        return jsonResult({
          team: { id: team.id, name: team.name, lead: team.lead },
          you: author,
          members: (team.roster || []).map((m) => ({ name: m.name, provider: m.provider, model: m.model || null })),
          blackboardEntries: stats.blackboardEntries,
          inboxPending: stats.inboxPending,
          plan: {
            total: steps.length,
            open: open.length,
            steps: steps.slice(-20).map((s) => ({
              id: String(s.id).slice(0, 8), agent: s.agent, status: s.status,
              brief: String(s.brief).slice(0, 160),
            })),
          },
        });
      }

      default:
        return textResult(`unknown tool: ${name}`, true);
    }
  } catch (err) {
    // Fail-open per tool: an error is a tool result, never a transport failure.
    return textResult(`team tool failed: ${err?.message || err}`, true);
  }
}

/**
 * Handle one JSON-RPC message. `teamId`/`agent` come from the endpoint URL
 * baked in by teamMcpTarget(); both are required for tools/call.
 */
export async function handleTeamMcpPayload(payload, { teamId = null, agent = null } = {}) {
  const handleOne = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    switch (method) {
      case "initialize":
        if (!isRequest) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: TEAM_MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: TEAM_MCP_SERVER_NAME, version: "1.0" },
          },
        };
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return isRequest ? { jsonrpc: "2.0", id, result: {} } : null;
      case "tools/list":
        return isRequest
          ? { jsonrpc: "2.0", id, result: { tools: TOOLS } }
          : null;
      case "tools/call": {
        if (!isRequest) return null;
        const name = params?.name;
        const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        if (!teamId) return { jsonrpc: "2.0", id, result: textResult("team context missing (no team in endpoint URL)", true) };
        const team = await getTeamById(teamId);
        if (!team) return { jsonrpc: "2.0", id, result: textResult(`team not found: ${teamId}`, true) };
        const result = await callTool(name, args, { team, agent });
        return { jsonrpc: "2.0", id, result };
      }
      default:
        if (!isRequest) return null;
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        };
    }
  };

  if (Array.isArray(payload)) {
    const out = [];
    for (const msg of payload) {
      const r = await handleOne(msg);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleOne(payload);
}
