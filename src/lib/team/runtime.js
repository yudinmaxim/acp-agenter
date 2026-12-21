/**
 * Team orchestration runtime (phase P1) — drives a dialogue that has an
 * agent team through the web prompt path.
 *
 * Model: actor-style mail. The user's message is routed to roster members
 * (@mentions, or the lead by default — strict addressing, no broadcast
 * guessing). Each member turn runs on that member's own child session
 * (resumed via childSessions["team:<name>"]), streams chunks tagged with
 * the member name, auto-posts the reply to the blackboard and appends it
 * to the dialogue feed. After every turn the runtime scans member inboxes
 * and wakes whoever has pending mail — agents cannot wake each other, the
 * runtime does it for them. Wakes are bounded per member and per run.
 */

import { getAcpDialogueById, upsertAcpDialogue } from "@/lib/db/repos/acpDialoguesRepo.js";
import {
  addBlackboardEntry,
  listBlackboard,
  listPendingInbox,
  markInboxRead,
} from "@/lib/db/repos/teamRepo.js";
import { memoryMcpTarget } from "@/lib/mcp/memoryTarget.js";
import { teamMcpTarget } from "@/lib/mcp/teamTarget.js";
import { buildMcpProxyTargets } from "@/lib/mcp/proxyTargets.js";
import { isBuiltinMcpEnabled } from "@/lib/mcp/builtinMcp.js";
import {
  classifyAction,
  decidePermission,
  chooseOption,
  rememberToolKind,
  targetPaths,
} from "open-sse/executors/lib/acpPermissions.js";
import { estimateTokens } from "open-sse/executors/lib/acpCommon.js";
import { ACP_PROMPT_STALL_TIMEOUT_MS } from "open-sse/config/runtimeConfig.js";
import { acpUsageToTokens } from "open-sse/acp/server.js";
import { trackPendingRequest, saveRequestUsage } from "@/lib/usageDb.js";

const MAX_AUTO_WAKES_PER_MEMBER = 15;
const MAX_TEAM_TURNS_PER_RUN = 100;
const HISTORY_ASSISTANT_MAX_CHARS = 8000;
const BOARD_DIGEST_ENTRIES = 5;
const BOARD_BODY_MAX_CHARS = 4000;
const MAIL_INJECT_LIMIT = 10;

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
  }
  return typeof content?.text === "string" ? content.text : "";
}

function memberKey(name) {
  return `team:${name}`;
}

// ─── Addressing ─────────────────────────────────────────────────────

const MENTION_RE = /(?:^|[\s(])@([A-Za-z][A-Za-z0-9_-]*)/g;

function memberByName(team, name) {
  const wanted = String(name || "").trim().toLowerCase();
  return (team.roster || []).find((m) => m.name.toLowerCase() === wanted) || null;
}

/**
 * Extract @mentions from the user text. A token is skipped when followed by
 * "(" (decorator/call style) or "/" (npm scope like @scope/pkg) — those are
 * not agent addresses. Member names containing dots cannot be mentioned;
 * they remain reachable as lead or via the roster default. Returns
 * { members, unknown, leadMissing }.
 */
function parseMentions(team, text) {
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

function rosterLabel(team) {
  return (team.roster || []).map((m) => `@${m.name}`).join(", ");
}

// ─── Member context ─────────────────────────────────────────────────

function memberModelSelector(member) {
  return member.model ? `${member.provider}/${member.model}` : member.provider;
}

/** Compact per-turn context: who you are, who else is here, recent board. */
async function buildMemberContext(team, member) {
  const lines = [
    `[Team "${team.name}"] You are "${member.name}" (provider ${member.provider}).`,
    `Members: ${(team.roster || []).map((m) => `${m.name} (${m.provider})`).join(", ")}.`,
    team.lead ? `Lead: ${team.lead}.` : "No lead — the user dispatches directly.",
    "Coordinate through the acp-agenter-team MCP tools: team_post for shared findings, team_send for addressed mail, team_inbox to check mail, team_board to read the blackboard.",
  ];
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

function formatMailMessage(m) {
  const refs = Array.isArray(m.refs) && m.refs.length ? ` refs=${m.refs.join(",")}` : "";
  return `#${String(m.id).slice(0, 8)} ${m.kind} from ${m.fromAgent} → ${m.toAgent} (${m.createdAt})${refs}\n${m.body}`;
}

async function memberMcpServers(team, member, cwd) {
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

// ─── Member turn driver ─────────────────────────────────────────────

/**
 * Run one prompt turn on a member's child session. `taskBlocks` are the
 * prompt content blocks; returns { text, usage, stopReason } or throws.
 * Child→client requests are answered from the member's permission policy.
 */
async function runMemberTurn({
  child,
  taskBlocks,
  policy,
  workspaceCwd,
  onChunk,
  log,
}) {
  const seenToolKinds = new Map();
  let assistantText = "";
  let promptUsage = null;
  let stopReason = null;
  let promptError = null;
  let unsubscribe = null;
  let stallTimer = null;
  let resolveResult = null;
  let rejectResult = null;
  let responseId = null;

  const done = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      promptError = new Error(`agent stopped responding (no update for ${Math.round(ACP_PROMPT_STALL_TIMEOUT_MS / 1000)}s)`);
      unsubscribe?.();
      rejectResult?.(promptError);
    }, ACP_PROMPT_STALL_TIMEOUT_MS);
    stallTimer.unref?.();
  };

  unsubscribe = child.onMessage((msg) => {
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      // Child→client request (permissions, fs, terminal…). The web client
      // implements no fs/terminal channel; permissions are answered from
      // policy, everything else is refused explicitly so nothing hangs.
      const base = { jsonrpc: "2.0", id: msg.id };
      let reply;
      if (msg.method === "session/request_permission") {
        const toolCall = msg.params?.toolCall || {};
        const action = classifyAction(toolCall, seenToolKinds);
        const paths = targetPaths(toolCall);
        const decided = decidePermission({ action, paths, policy, workspaceCwd, log });
        const option = chooseOption(msg.params?.options, decided.value);
        reply = option
          ? { ...base, result: { outcome: { outcome: "selected", optionId: option.optionId } } }
          : { ...base, result: { outcome: { outcome: "cancelled" } } };
      } else {
        reply = { ...base, error: { code: -32601, message: `client method not supported: ${msg.method}` } };
      }
      try { child.sendRpcRaw?.(reply); } catch { /* child gone */ }
      return;
    }
    if (msg.method === "session/update") {
      armStall();
      const update = msg.params?.update || msg.params;
      if (update?.sessionUpdate === "context_usage_update"
          && update.source === "provider_usage"
          && Number.isFinite(update.usedTokens)) {
        promptUsage = { ...(promptUsage || {}), prompt_tokens: update.usedTokens };
      }
      if (update?.sessionUpdate === "agent_message_chunk") {
        const chunk = contentText(update.content);
        if (chunk) {
          assistantText += chunk;
          onChunk?.(chunk);
        }
      }
      rememberToolKind(seenToolKinds, update);
      return;
    }
    if (msg.id === responseId) {
      clearTimeout(stallTimer);
      if (msg.error) {
        rejectResult?.(new Error(msg.error.message || "agent prompt failed"));
      } else {
        stopReason = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(msg.result?.stopReason)
          ? msg.result.stopReason
          : "end_turn";
        promptUsage = msg.result?.usage || promptUsage;
        resolveResult?.({ stopReason, usage: promptUsage });
      }
    }
  });

  armStall();
  responseId = child.sendRpc("session/prompt", { sessionId: child.sessionId, prompt: taskBlocks });
  if (!responseId) {
    clearTimeout(stallTimer);
    unsubscribe?.();
    throw new Error("failed to send session/prompt to child");
  }
  const result = await done;
  unsubscribe?.();
  clearTimeout(stallTimer);
  if (promptUsage?.prompt_tokens && !promptUsage.completion_tokens && assistantText) {
    promptUsage = { ...promptUsage, completion_tokens: estimateTokens(assistantText), estimated_completion: true };
  }
  return { text: assistantText, usage: result.usage, stopReason: result.stopReason };
}

// ─── Main entry ─────────────────────────────────────────────────────

/**
 * Run a user prompt against a team dialogue. Streams events through
 * onEvent({type:"chunk"|"team", ...}) and returns { stopReason, turns }.
 */
export async function runTeamDialoguePrompt({
  dialogueId,
  text,
  team,
  openChild,
  getPolicy,
  onEvent = () => {},
  log = () => {},
}) {
  const promptText = typeof text === "string" ? text.trim() : "";
  if (!promptText) throw httpError("prompt text is required", 400);

  const stored = await getAcpDialogueById(dialogueId);
  if (!stored) throw httpError("dialogue not found", 404);
  if (!stored.cwd) throw httpError("dialogue has no working directory", 400);
  const cwd = stored.cwd;

  // ── Route the user message ──
  const { members: mentioned, unknown, leadMissing } = parseMentions(team, promptText);
  if (leadMissing) {
    throw httpError(`team "${team.name}" has no lead — @lead is not addressable; use a member name (${rosterLabel(team)})`, 400);
  }
  if (unknown.length) {
    throw httpError(
      `unknown team member${unknown.length > 1 ? "s" : ""} ${unknown.map((u) => `@${u}`).join(", ")} — address a roster member (${rosterLabel(team)})`,
      400,
    );
  }
  let recipients;
  if (mentioned.length) {
    recipients = mentioned;
  } else if (team.lead) {
    const lead = memberByName(team, team.lead);
    if (!lead) throw httpError(`team lead "${team.lead}" is not a roster member`, 500);
    recipients = [lead];
  } else {
    throw httpError(`team "${team.name}" has no lead — address a member directly: ${rosterLabel(team)}`, 400);
  }

  onEvent({ type: "team", event: "route", recipients: recipients.map((m) => m.name), mentions: mentioned.map((m) => m.name) });

  // ── Run state ──
  const history = Array.isArray(stored.history) ? [...stored.history] : [];
  const childSessions = { ...(stored.childSessions || {}) };
  const liveChildren = new Map(); // member.name → child handle (this run only)
  const autoWakes = new Map(); // member.name → count of mail-triggered turns
  let totalTurns = 0;
  let limitHit = false;

  const emitLimitOnce = (reason) => {
    if (limitHit) return;
    limitHit = true;
    onEvent({ type: "team", event: "limit", reason });
    log("warn", `team run limit reached for ${dialogueId}: ${reason}`);
  };

  const persistDialogue = async () => {
    try {
      await upsertAcpDialogue({
        id: dialogueId,
        cwd,
        provider: stored.provider || null,
        currentModel: stored.currentModel || null,
        transcript: stored.transcript || [],
        childSessions,
        history,
        historyDropped: stored.historyDropped || 0,
        skillId: stored.skillId || "none",
        appliedSkills: stored.appliedSkills || [],
        executionMode: stored.executionMode || "development",
      });
    } catch (err) {
      log("error", `team dialogue persist failed: ${err?.message || err}`);
    }
  };

  history.push({ role: "user", text: promptText.slice(0, HISTORY_ASSISTANT_MAX_CHARS) });
  await persistDialogue();

  const memberNames = (team.roster || []).map((m) => m.name);

  /** Pending mail visible to a member (direct + unread broadcasts). */
  async function pendingMailFor(member) {
    try {
      return await listPendingInbox({ teamId: team.id, agent: member.name, limit: MAIL_INJECT_LIMIT });
    } catch {
      return [];
    }
  }

  /**
   * One member turn. kind "task" carries the user's text; kind "mail"
   * carries injected inbox content (already marked read by the caller).
   */
  async function memberTurn(member, { kind, taskText, mail = [] }) {
    const isAuto = kind === "mail";
    if (isAuto) {
      const wakes = autoWakes.get(member.name) || 0;
      if (wakes >= MAX_AUTO_WAKES_PER_MEMBER || totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
        emitLimitOnce(`auto-wake cap reached (${MAX_AUTO_WAKES_PER_MEMBER}/member, ${MAX_TEAM_TURNS_PER_RUN}/run)`);
        return null;
      }
      autoWakes.set(member.name, wakes + 1);
    }
    if (totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
      emitLimitOnce(`team turn cap reached (${MAX_TEAM_TURNS_PER_RUN}/run)`);
      return null;
    }
    totalTurns += 1;

    onEvent({ type: "team", event: "member_start", agent: member.name, kind, provider: member.provider });

    // Resolve or open the member's child session.
    let child = liveChildren.get(member.name);
    let resumedFrom = null;
    if (!child) {
      const key = memberKey(member.name);
      resumedFrom = childSessions[key]?.childSessionId || null;
      const mcpServers = await memberMcpServers(team, member, cwd);
      child = await openChild({
        cwd,
        mcpServers,
        model: memberModelSelector(member),
        resumeSessionId: resumedFrom,
        executionMode: stored.executionMode || "development",
      });
      if (!child?.sessionId) throw new Error(`member ${member.name}: provider ${member.provider} failed to create session`);
      liveChildren.set(member.name, child);
    }

    const context = await buildMemberContext(team, member);
    const blocks = [];
    if (kind === "task") {
      blocks.push({ type: "text", text: `${context}\n\n[User request — addressed to you as "${member.name}"]\n${taskText}` });
    } else {
      const mailText = mail.map(formatMailMessage).join("\n\n---\n\n");
      blocks.push({
        type: "text",
        text: `${context}\n\n[Team mail] You have ${mail.length} new message(s), already marked read:\n\n${mailText}\n\nReply to senders with team_send (kind 'answer' for requests) and post outcomes with team_post.`,
      });
    }

    const policy = typeof getPolicy === "function" ? getPolicy(member.provider) : null;
    const accountingModel = member.model || member.provider || "default";
    trackPendingRequest(accountingModel, member.provider, null, true);
    let result;
    try {
      result = await runMemberTurn({
        child,
        taskBlocks: blocks,
        policy,
        workspaceCwd: cwd,
        onChunk: (chunk) => onEvent({ type: "chunk", agent: member.name, text: chunk }),
        log,
      });
    } finally {
      trackPendingRequest(accountingModel, member.provider, null, false, result?.stopReason !== "end_turn");
    }

    const replyText = (result?.text || "").trim();
    if (replyText) {
      history.push({ role: "assistant", agent: member.name, text: replyText.slice(0, HISTORY_ASSISTANT_MAX_CHARS) });
      // Deterministic sync layer: every finished turn lands on the
      // blackboard so teammates (and later context digests) see it even
      // when the agent never calls team_post itself.
      try {
        await addBlackboardEntry({
          teamId: team.id,
          author: member.name,
          kind: "status",
          title: `${member.name} turn result`,
          body: replyText.slice(0, BOARD_BODY_MAX_CHARS),
        });
      } catch (err) {
        log("warn", `blackboard auto-post failed for ${member.name}: ${err?.message || err}`);
      }
    }

    // Persist this member's resumable session id + the grown history.
    childSessions[memberKey(member.name)] = {
      childSessionId: child.sessionId,
      currentModel: child.currentModel || member.model || null,
      provider: member.provider,
      active: false,
      lastUsedAt: new Date().toISOString(),
    };
    await persistDialogue();

    saveRequestUsage({
      provider: member.provider,
      model: accountingModel,
      tokens: acpUsageToTokens(result?.usage),
      status: "200 OK",
      endpoint: "acp",
    }).catch((err) => log("error", `team usage persistence failed: ${err?.message || err}`));

    onEvent({ type: "team", event: "member_done", agent: member.name, chars: replyText.length, stopReason: result?.stopReason || "end_turn" });
    return result;
  }

  /**
   * Wake members that have pending mail, one turn at a time, rescanning
   * after each — a woken member's replies can produce new mail, and the
   * loop only ends when nobody has anything unread (or a cap stops it).
   * Mail is marked read BEFORE the turn: injection is the delivery, so the
   * agent's own team_inbox call cannot hand it the same message twice.
   */
  async function drainMail() {
    for (;;) {
      if (totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
        emitLimitOnce(`team turn cap reached (${MAX_TEAM_TURNS_PER_RUN}/run)`);
        return;
      }
      let next = null;
      let mail = [];
      for (const member of team.roster || []) {
        if ((autoWakes.get(member.name) || 0) >= MAX_AUTO_WAKES_PER_MEMBER) continue;
        const pending = await pendingMailFor(member);
        if (pending.length) {
          next = member;
          mail = pending;
          break;
        }
      }
      if (!next) return;
      try {
        await markInboxRead({
          teamId: team.id,
          agent: next.name,
          ids: mail.map((m) => m.id),
          members: memberNames,
        });
        await memberTurn(next, { kind: "mail", mail });
      } catch (err) {
        log("error", `team mail turn failed for ${next.name}: ${err?.message || err}`);
        onEvent({ type: "team", event: "member_error", agent: next.name, message: String(err?.message || err) });
      }
    }
  }

  try {
    // User-addressed turns run sequentially — members see each other's
    // results through the blackboard digest injected into their context.
    for (const member of recipients) {
      try {
        await memberTurn(member, { kind: "task", taskText: promptText });
      } catch (err) {
        log("error", `team task turn failed for ${member.name}: ${err?.message || err}`);
        onEvent({ type: "team", event: "member_error", agent: member.name, message: String(err?.message || err) });
      }
      // Mail produced during this turn is drained before the next recipient
      // starts, so a request→answer pair does not wait for the whole batch.
      await drainMail();
    }
    await drainMail();
    return { stopReason: "end_turn", turns: totalTurns };
  } finally {
    for (const child of liveChildren.values()) {
      try { child?.dispose?.(); } catch { /* already dead */ }
    }
    await persistDialogue().catch(() => {});
  }
}
