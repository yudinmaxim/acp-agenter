/**
 * AcpAgentServer — the ACP *agent* (server) side of acp-agenter.
 *
 * Zed spawns acp-agenter as an External Agent and speaks ACP v1 over stdio: it
 * sends `initialize`, `session/new`, `session/prompt` … and we answer. Each
 * incoming dialogue is routed into an internal ACP child agent (codex-acp and
 * friends) through `openChild`, so acp-agenter is a transparent proxy — the
 * live-session state that kills the REST history-resend problem lives on the
 * child, held open by Zed driving only deltas.
 *
 * Isolation (spec §6): the primary key is the *external* sessionId Zed gives
 * us — immutable and restart-surviving — never (cwd,model,provider) and never
 * the child process (ACP multiplexes several sessions on one child, which
 * would fuse dialogues). Two Zed tabs in one project get two registry rows.
 *
 * This module is transport-agnostic and side-effect free: it takes an inbound
 * JSON-RPC message and writes outbound frames through `write`. stdio framing,
 * child spawning and the model catalog are injected, which is what makes the
 * whole external contract testable against a fake child.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import { createShadowTranscript } from "./transcript.js";
import { getAcpDialogueById, getAcpDialogues, upsertAcpDialogue, deleteAcpDialogue } from "../../src/lib/db/repos/acpDialoguesRepo.js";
import { trackPendingRequest, saveRequestUsage } from "../../src/lib/usageDb.js";
import { makeKv } from "../../src/lib/db/helpers/kvStore.js";
import { applyAgentSkills, agentSkillReceipt, estimateTokens } from "../executors/lib/acpCommon.js";
import { classifyAction, rememberToolKind, targetPaths } from "../executors/lib/acpPermissions.js";
import { DEFAULT_SKILL_IDS } from "../../src/shared/constants/skills.js";
import { ACP_CANCEL_GRACE_MS, ACP_PROMPT_STALL_TIMEOUT_MS, ACP_TOOL_USE_NOTES } from "../config/runtimeConfig.js";
import { redactSecrets } from "../../src/lib/secretRedaction.js";
import { addTurnMemory, digestMemory } from "../../src/lib/db/repos/projectMemoryRepo.js";
import { buildRelevantMemoryBlock } from "../../src/lib/memory/relevantMemory.js";
import { ensureStructureMemory } from "../../src/lib/memory/projectScanner.js";
import { memoryMcpTarget } from "../../src/lib/mcp/memoryTarget.js";
import { teamMcpTarget } from "../../src/lib/mcp/teamTarget.js";
import {
  getTeamByDialogueId,
  resolveTeamAgent,
  addBlackboardEntry,
  listPendingInbox,
  markInboxRead,
} from "../../src/lib/db/repos/teamRepo.js";
import {
  MAX_AUTO_WAKES_PER_MEMBER,
  MAX_TEAM_TURNS_PER_RUN,
  MAIL_INJECT_LIMIT,
  NO_PROGRESS_WAKE_LIMIT,
  TEAM_RUN_TOKEN_BUDGET,
  buildMemberContext,
  countMemberAuthoredEntries,
  createTeamRunState,
  formatMailMessage,
  memberByName,
  memberKey,
  memberMcpServers,
  memberModelSelector,
  memberPathAllowed,
  MEMBER_SCOPED_ACTIONS,
  noteAutoWake,
  noteTeamUsage,
  parseMentions,
  rosterLabel,
  teamBudgetExceeded,
} from "../../src/lib/team/shared.js";
import { ensureTeamForDialogue } from "../../src/lib/team/projectFile.js";
import { isBuiltinMcpEnabled } from "../../src/lib/mcp/builtinMcp.js";
import { buildMcpProxyTargets } from "../../src/lib/mcp/proxyTargets.js";

// In-flight prompts are mirrored into the shared kv store: the dashboard's
// pending-request map is per-process memory, and this server usually runs
// in its own process (Zed spawns cli.js per thread), so without this the
// usage diagram never sees ACP activity. Readers filter stale entries by
// age and dead pid.
const acpActivity = makeKv("acpActivity");
const ACP_ACTIVITY_VALUE = (provider, model, sessionId) => ({
  provider,
  model,
  account: `ACP·${String(sessionId).slice(0, 8)}`,
  startedAt: Date.now(),
  pid: process.pid,
  hostname: os.hostname(),
});

// Agent capabilities we can honestly advertise. loadSession is guaranteed by
// our own ShadowTranscript (M3), not by the child, so it is always safe to
// claim. authMethods:[] means "already authorized" (Q5) — acp-agenter is
// operator-run and children authorize through it.
const AGENT_CAPABILITIES = {
  loadSession: true,
  sessionCapabilities: { resume: {}, close: {} },
  promptCapabilities: { image: true, embeddedContext: true },
  mcpCapabilities: { http: true },
};

const PROTOCOL_VERSION = 1;

// Append the router's MCP servers to an ACP mcpServers list: the built-in
// project-memory endpoint plus every active registry server (proxied through
// /api/mcp-proxy/<id>, so no upstream credential reaches the agent) and the
// opt-in host-runner stdio plugin. Caller- or client-supplied servers come
// first and win name collisions; everything is fail-open so MCP setup can
// never break session setup.
//
// `dialogueId`/`provider` enable the team MCP: when the dialogue has an
// agent team, the session gets a team endpoint scoped to the roster member
// this provider maps to (blackboard + mail tools).
async function withRouterMcp(mcpServers, cwd, { dialogueId = null, provider = null } = {}) {
  const list = Array.isArray(mcpServers) ? [...mcpServers] : [];
  const seen = new Set(list.map((s) => s?.name).filter(Boolean));
  const push = (target) => {
    if (target?.name && !seen.has(target.name)) {
      seen.add(target.name);
      list.push(target);
    }
  };
  try {
    if (await isBuiltinMcpEnabled("memory")) {
      push(memoryMcpTarget({ projectRoot: cwd || null }));
    }
  } catch { /* memory MCP is optional */ }
  try {
    if (dialogueId && (await isBuiltinMcpEnabled("team"))) {
      const team = await getTeamByDialogueId(dialogueId);
      if (team) {
        push(teamMcpTarget({ teamId: team.id, agent: resolveTeamAgent(team, { provider }) || provider }));
      }
    }
  } catch { /* team MCP is optional */ }
  try {
    for (const target of await buildMcpProxyTargets()) push(target);
  } catch { /* registry MCP must never break session setup */ }
  return list;
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

// How many parked provider children one dialogue may keep in the provider
// cache before the oldest (excluding the active one) is disposed. Each parked
// child keeps its live agent context, which is the cheapest and most faithful
// "restore" when the dialogue hops back to it (M4 provider switching).
const MAX_CACHED_CHILDREN = 3;

// Cross-provider context replay (M4): a freshly opened child starts with an
// empty agent context, so the dialogue's user/assistant turns are injected
// as one synthetic prompt. Bounds keep the replay affordable on long chats.
const HISTORY_MAX_ENTRIES = 200;
const REPLAY_MAX_ENTRIES = 40;
const REPLAY_MAX_CHARS = 24000;
const ASSISTANT_ENTRY_MAX_CHARS = 8000;

// Replay-time secret redaction lives in src/lib/secretRedaction.js (shared
// with the project-memory repo). History stores raw user/assistant text, and
// the [Context update] prefix forwards it verbatim to whichever provider is
// activated next — redacting at render time keeps storage faithful while
// cross-provider replay cannot leak common token shapes. Best-effort only.

function pushHistory(dialogue, entry) {
  if (!dialogue.history) dialogue.history = [];
  dialogue.history.push(entry);
  if (dialogue.history.length > HISTORY_MAX_ENTRIES) {
    // awareness is an index into history — shift it with the splice so a
    // trimmed head does not silently re-deliver or skip entries.
    const removed = dialogue.history.length - HISTORY_MAX_ENTRIES;
    dialogue.history.splice(0, removed);
    dialogue.historyDropped = (dialogue.historyDropped || 0) + removed;
    for (const childEntry of dialogue.children?.values() || []) {
      if (childEntry.awareness != null) childEntry.awareness = Math.max(0, childEntry.awareness - removed);
    }
  }
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

// Render one history entry for replay: secrets redacted, turn status
// surfaced so a cancelled/failed exchange is not passed off as completed.
function renderHistoryLine(entry) {
  const who = entry.role === "user"
    ? "User"
    : entry.agent
      ? `Assistant(@${entry.agent})`
      : "Assistant";
  const suffix = entry.status === "error" ? " [turn failed]" : entry.status === "cancelled" ? " [cancelled]" : "";
  return `${who}: ${redactSecrets(entry.text)}${suffix}`;
}

function buildHistoryText(entries, intro, outro, { historyDropped = 0 } = {}) {
  const tail = (entries || []).slice(-REPLAY_MAX_ENTRIES);
  const droppedBeforeWindow = Math.max(0, (entries?.length || 0) - tail.length);
  const lines = [];
  let used = 0;
  let droppedByBudget = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i];
    const line = renderHistoryLine(entry);
    if (used + line.length > REPLAY_MAX_CHARS) {
      droppedByBudget = i + 1;
      break;
    }
    lines.unshift(line);
    used += line.length;
  }
  if (!lines.length) return "";
  const notes = [];
  const omitted = droppedBeforeWindow + droppedByBudget;
  if (omitted > 0) notes.push(`[${omitted} earlier ${omitted === 1 ? "entry" : "entries"} omitted — context truncated]`);
  if (historyDropped > 0) notes.push("[earliest dialogue history was trimmed and is no longer available]");
  return [intro, ...notes, ...lines, outro].join("\n");
}

// Map the ACP session/prompt `usage` object onto the token keys
// usageRepo/saveRequestUsage understands. Agents report slightly
// different shapes (codex: inputTokens/outputTokens/totalTokens/
// thoughtTokens/cachedReadTokens; others may send OpenAI-style names) —
// accept both, keep the extras for the raw `tokens` blob.
export function acpUsageToTokens(usage) {
  if (!usage || typeof usage !== "object") return {};
  const input = usage.inputTokens ?? usage.prompt_tokens ?? usage.input ?? 0;
  const output = usage.outputTokens ?? usage.completion_tokens ?? usage.output ?? 0;
  const total = usage.totalTokens ?? usage.total_tokens ?? (input + output);
  if (!input && !output && !total) return {};
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(usage.thoughtTokens != null ? { thought_tokens: usage.thoughtTokens } : {}),
    ...(usage.cachedReadTokens != null ? { cached_read_tokens: usage.cachedReadTokens } : {}),
    ...(usage.estimated_completion ? { completion_tokens_estimated: true } : {}),
  };
}

// Context the child has not seen is merged into the next real prompt as a
// prefix — one model turn instead of a separate injection turn. The intro
// must make clear the transcript is background, not the request itself.
function buildContextPrefix(entries, { historyDropped = 0 } = {}) {
  return buildHistoryText(
    entries,
    "[Context update] This dialogue continues an earlier conversation you were not part of. The transcript below is history for context only — do not answer it. The user's actual request follows after [End of update].",
    "[End of update]",
    { historyDropped },
  );
}

const EXECUTION_MODES = new Set(["planning", "development"]);

function modeInstruction(mode) {
  if (mode === "planning") {
    return "[AcpAgenter execution mode: Planning] Analyze the request and relevant project context, then provide a concise actionable plan. Do not edit files or run commands that change project state. Wait for an explicit implementation request.";
  }
  return "[AcpAgenter execution mode: Development] Carry out the requested implementation in the project, using available tools as appropriate, and summarize the changes.";
}

function matchingModeValue(option, mode) {
  const choices = (option?.options || []).map((entry) => typeof entry === "string" ? entry : entry?.value).filter(Boolean);
  const pattern = mode === "planning" ? /plan|planning|architect|read.?only/i : /agent|develop|code|build|default|edit/i;
  return choices.find((value) => pattern.test(String(value))) || null;
}

function childModeRequest(child, mode) {
  const configured = child?.sessionMode?.values?.[mode];
  if (configured) {
    const config = child.sessionMode;
    return { method: config.method || "session/set_mode", params: { sessionId: child.sessionId, [config.param || "modeId"]: configured } };
  }
  const modes = child?.sessionModes?.availableModes || [];
  const modePattern = mode === "planning" ? /plan|planning|architect/i : /agent|develop|code|build|default|edit/i;
  const nativeMode = modes.find((entry) => modePattern.test(`${entry.id || ""} ${entry.name || ""}`));
  if (nativeMode?.id) return { method: "session/set_mode", params: { sessionId: child.sessionId, modeId: nativeMode.id } };
  const option = (child?.configOptions || []).find((entry) => entry.id === "mode" || entry.category === "mode");
  const value = matchingModeValue(option, mode);
  if (option?.id && value) {
    return { method: "session/set_config_option", params: { sessionId: child.sessionId, configId: option.id, value } };
  }
  return null;
}

async function setChildExecutionMode(child, mode) {
  const request = childModeRequest(child, mode);
  if (!request || typeof child?.sendRpc !== "function" || typeof child?.onMessage !== "function") return false;
  let responseId;
  let unsubscribe;
  const response = new Promise((resolve, reject) => {
    unsubscribe = child.onMessage((message) => {
      if (message.id !== responseId) return;
      unsubscribe?.();
      if (message.error) reject(new Error(message.error.message || "agent rejected execution mode"));
      else resolve(true);
    });
  });
  responseId = child.sendRpc(request.method, request.params);
  if (!responseId) {
    unsubscribe?.();
    return false;
  }
  await response;
  return true;
}

/**
 * @param {object} deps
 * @param {(frame: object) => void} deps.write            emit one outbound JSON-RPC frame (object, not a line)
 * @param {(opts: { cwd: string, mcpServers: Array }) => Promise<object>} deps.openChild
 *        open a live child session; resolves to a ChildHandle:
 *        { provider, sessionId, catalog, currentModel, configOptions?, sendRpc, onMessage, dispose }
 * @param {() => Array<{ modelId: string, name?: string, provider?: string }>} [deps.modelCatalog]
 *        catalog offered at initialize (spec Q3: every provider's models)
 * @param {(level: string, msg: string) => void} [deps.log] server-side logging (must go to stderr)
 * @param {object} [deps.clientInfo]            name/version echoed into initialize
 */
export function createAcpServer({ write, openChild, modelCatalog, modelOptions, extraOptions: extraOptionsBuilder, resolveSkill, defaultSkillIds = DEFAULT_SKILL_IDS, log = () => {}, clientInfo = {} }) {
  // zedSessionId → { provider, currentModel, childSessionId, child, transcript, cwd }
  const dialogues = new Map();
  const childRequests = new Map();

  // ACP config options carry one value each, so parallel skill choice is three
  // select slots. Slots are positional and may be empty; the same skill in two
  // slots is applied once.
  const SKILL_SLOT_OPTION_IDS = ["acp-agenter_skill", "acp-agenter_skill_2", "acp-agenter_skill_3"];

  function skillSlotsOf(dialogue) {
    const stored = Array.isArray(dialogue?.skillIds) ? dialogue.skillIds : [];
    return SKILL_SLOT_OPTION_IDS.map((_, index) => {
      const value = stored[index];
      if (typeof value === "string" && value && value !== "none") return value;
      // Backward compatibility: older dialogues stored one skillId.
      if (index === 0 && typeof dialogue?.skillId === "string" && dialogue.skillId !== "none") {
        return dialogue.skillId;
      }
      return "";
    });
  }

  function setSkillSlot(dialogue, index, value) {
    const slots = skillSlotsOf(dialogue);
    slots[index] = value === "none" ? "" : value;
    dialogue.skillIds = slots;
    // Mirror the first slot into the legacy field older readers use.
    dialogue.skillId = slots[0] || "none";
  }

  async function persist(sessionId, dialogue) {
    // Team member sessions ("team:<name>" keys) are owned by the web team
    // runtime, not by this provider cache — carry them through untouched so
    // a Zed-driven persist cannot erase resumable member sessions.
    const priorTeamSessions = Object.fromEntries(
      Object.entries(dialogue.childSessions || {}).filter(([key]) => key.startsWith("team:")),
    );
    // Live team member children (Zed path keeps them parked between turns)
    // override the persisted resume ids with their current session state.
    for (const [name, entry] of dialogue.teamChildren || []) {
      if (entry?.child) {
        priorTeamSessions[memberKey(name)] = {
          childSessionId: entry.childSessionId,
          currentModel: entry.currentModel,
          provider: entry.provider,
          active: true,
          lastUsedAt: new Date().toISOString(),
        };
      }
    }
    dialogue.childSessions = { ...collectChildSessions(dialogue), ...priorTeamSessions };
    const payload = {
      id: sessionId,
      cwd: dialogue.cwd,
      provider: dialogue.provider,
      currentModel: dialogue.currentModel,
      transcript: dialogue.transcript.getAll(),
      childSessions: dialogue.childSessions,
      history: dialogue.history || [],
      historyDropped: dialogue.historyDropped || 0,
      skillId: dialogue.skillId || "none",
      skillIds: skillSlotsOf(dialogue),
      appliedSkills: dialogue.appliedSkills || [],
      executionMode: dialogue.executionMode || "development",
      teamMode: dialogue.teamMode,
    };
    try {
      await upsertAcpDialogue(payload);
    } catch (err) {
      // A lost write silently erases the turn for every future provider
      // (research §2e): retry once before giving up to the caller's .catch.
      log("warn", `dialogue persist failed, retrying once: ${err?.message || err}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await upsertAcpDialogue(payload);
    }
  }

  // persist() serializes the whole transcript to SQLite — doing that on
  // every session/update is O(n²) under token streaming and was the heap
  // blow-up. Updates mark the dialogue dirty; a trailing timer flushes at
  // most once per interval, and prompt completion always persists inline.
  const PERSIST_MIN_INTERVAL_MS = 2000;
  function schedulePersist(sessionId, dialogue) {
    if (dialogue.persistTimer) return;
    dialogue.persistTimer = setTimeout(() => {
      dialogue.persistTimer = null;
      if (!dialogues.has(sessionId)) return;
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
    }, PERSIST_MIN_INTERVAL_MS);
    dialogue.persistTimer.unref?.();
  }

  function cancelScheduledPersist(dialogue) {
    if (dialogue.persistTimer) {
      clearTimeout(dialogue.persistTimer);
      dialogue.persistTimer = null;
    }
  }

  async function loadStored(sessionId) {
    return getAcpDialogueById(sessionId);
  }
  let clientCapabilities = {};

  function sendNotification(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }

  // Debug logging runs unconditionally to stderr, so it must not stringify
  // whole session/update payloads: terminal_output_delta chunks are huge
  // and the stringify itself is the allocation spike under load.
  function slimUpdateForLog(update) {
    if (!update || typeof update !== "object") return update;
    const out = { ...update };
    if ("content" in out) out.content = "[omitted]";
    if ("rawInput" in out) out.rawInput = "[omitted]";
    if (out._meta && typeof out._meta === "object" && out._meta.terminal_output_delta) {
      out._meta = { ...out._meta, terminal_output_delta: "[truncated]" };
    }
    return out;
  }

  function logPayload(msg) {
    if (msg?.method === "session/update") {
      const update = msg.params?.update || msg.params;
      return JSON.stringify({
        method: msg.method,
        params: { sessionId: msg.params?.sessionId, update: slimUpdateForLog(update) },
      });
    }
    return JSON.stringify(msg).slice(0, 2000);
  }

  function summarizeChildUpdate(update) {
    if (!update || typeof update !== "object") return { shape: typeof update };
    const content = update.content;
    const contentBlocks = Array.isArray(content) ? content : content ? [content] : [];
    return {
      sessionUpdate: update.sessionUpdate || null,
      contentType: Array.isArray(content) ? "array" : typeof content,
      blockTypes: contentBlocks.map((block) => block?.type || typeof block).slice(0, 8),
      textLengths: contentBlocks
        .filter((block) => typeof block?.text === "string")
        .map((block) => block.text.length)
        .slice(0, 8),
      hasMeta: Boolean(update._meta),
    };
  }

  function extractAcpText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((block) => typeof block?.text === "string" ? block.text : "").join("");
    }
    return typeof content?.text === "string" ? content.text : "";
  }

  const send = (obj) => write(obj);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
  const respondToChild = (dialogue, id, result) => dialogue.child?.sendRpcRaw?.({ jsonrpc: "2.0", id, result });
  const buildExtraOptions = async (...args) => {
    if (!extraOptionsBuilder) return [];
    try {
      return (await extraOptionsBuilder(...args)) || [];
    } catch (err) {
      log("warn", `ACP extra options unavailable: ${err?.message || err}`);
      return [];
    }
  };

  // ─── Per-provider child cache (M4 provider switching) ─────────────
  //
  // A provider switch used to dispose the outgoing child, killing its live
  // agent context outright. Instead each dialogue keeps a small provider →
  // child cache: the outgoing child is parked there and reused when the
  // dialogue hops back, so no context is lost in either direction.

  // Park a child under its provider key. Replaces any parked child of the
  // same provider that is not this very child (should not happen, but a
  // duplicate must not leak).
  function cacheChild(dialogue, entry) {
    if (!dialogue.children) dialogue.children = new Map();
    if (!entry?.provider || !entry.child) return;
    const previous = dialogue.children.get(entry.provider);
    if (previous?.child && previous.child !== entry.child) {
      try { previous.child.dispose?.(); } catch { /* already dead */ }
    }
    // awareness = how many dialogue.history entries this child has already
    // seen (natively while active, or via an injected delta). Frozen at park
    // time; on reactivation only the missing tail is delivered.
    dialogue.children.set(entry.provider, { ...entry, awareness: entry.awareness ?? (dialogue.history?.length || 0), lastUsedAt: Date.now() });
  }

  // Look up a live parked child for a provider and mark it recently used.
  function pickChild(dialogue, provider) {
    const entry = dialogue.children?.get(provider);
    if (!entry?.child) return null;
    entry.lastUsedAt = Date.now();
    return entry;
  }

  // Dispose parked children beyond the cap, oldest first, never the active one.
  function evictChildren(dialogue, activeProvider) {
    const map = dialogue.children;
    if (!map || map.size <= MAX_CACHED_CHILDREN) return;
    const overflow = map.size - MAX_CACHED_CHILDREN;
    const candidates = [...map.entries()]
      .filter(([id]) => id !== activeProvider)
      .sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
    for (let i = 0; i < Math.min(overflow, candidates.length); i++) {
      const [id, entry] = candidates[i];
      try { entry.child?.dispose?.(); } catch { /* already dead */ }
      map.delete(id);
      log("info", `evicted parked child ${id}`);
    }
  }

  // Serializable snapshot of live/parked child sessions, persisted with the
  // dialogue so a future resume pass (M5) can reconnect to them by id.
  function collectChildSessions(dialogue) {
    const out = {};
    if (dialogue.child && dialogue.provider) {
      out[dialogue.provider] = {
        childSessionId: dialogue.childSessionId,
        currentModel: dialogue.currentModel,
        active: true,
        // The live entry's watermark, not the raw history length: a failed
        // prompt rolls it back so a resumed child replays our history instead
        // of trusting only what the agent saved on its side.
        awareness: dialogue.children?.get(dialogue.provider)?.awareness
          ?? dialogue.history?.length ?? 0,
        lastUsedAt: new Date().toISOString(),
      };
    }
    for (const [id, entry] of dialogue.children || []) {
      if (!entry.child || out[id]) continue;
      out[id] = {
        childSessionId: entry.childSessionId,
        currentModel: entry.currentModel,
        active: false,
        awareness: entry.awareness ?? 0,
        lastUsedAt: new Date(entry.lastUsedAt || 0).toISOString(),
      };
    }
    return out;
  }

  // History a child has not seen is never injected as a separate turn —
  // onSessionPrompt merges it into the real prompt as a context prefix, so
  // a provider switch costs zero extra model turns. `awareness` on each
  // children-map entry is the index into dialogue.history up to which the
  // child has seen entries (natively while active, or via a merged prefix).

  // Re-point a reused child at the dialogue's current model. Fail-open: a
  // rejected model must not abort the switch — the child keeps its old model.
  async function pinChildModel(entry, childModel) {
    if (!entry.child || !childModel || childModel === entry.currentModel) return false;
    try {
      const responseId = entry.child.sendRpc("session/set_config_option", {
        sessionId: entry.childSessionId,
        configId: "model",
        value: childModel,
      });
      if (!responseId) return false;
      const response = await new Promise((resolve) => {
        const unsubscribe = entry.child.onMessage((message) => {
          if (message.id !== responseId) return;
          unsubscribe?.();
          resolve(message);
        });
      });
      if (response?.error) {
        log("warn", `child ${entry.provider} rejected model ${childModel}: ${response.error.message || "unknown"}`);
        return false;
      }
      log("info", `parked child ${entry.provider} re-pinned to model ${childModel}`);
      return true;
    } catch (err) {
      log("warn", `model re-pin failed for ${entry.provider}: ${err?.message || err}`);
      return false;
    }
  }

  // (Re)attach a live child to a dialogue that has none — after session/load
  // restored it from the DB, or when the active child died. The external
  // sessionId never changes; only the internal child is (re)opened.
  async function ensureActiveChild(dialogue, sessionId = null) {
    if (dialogue.child) return;
    if (!dialogue.provider) throw new Error("dialogue has no provider");
    const cached = pickChild(dialogue, dialogue.provider);
    if (cached) {
      dialogue.child = cached.child;
      dialogue.childSessionId = cached.childSessionId;
      dialogue.currentModel = cached.currentModel;
      log("info", `re-attached child from provider cache: ${dialogue.provider}/${dialogue.childSessionId}`);
      return;
    }
    const model = dialogue.currentModel ? `${dialogue.provider}/${dialogue.currentModel}` : "default";
    // Prefer native resume: the persisted childSessions snapshot carries the
    // agent-side session id, and ACP agents with loadSession (codex-acp)
    // restore full context from it. Unsupported agents fall back to
    // session/new inside the factory.
    const resumeSessionId = dialogue.childSessions?.[dialogue.provider]?.childSessionId || null;
    const executionMode = dialogue.executionMode || "development";
    const child = await openChild({ cwd: dialogue.cwd, mcpServers: await withRouterMcp(dialogue.clientMcpServers || [], dialogue.cwd, { dialogueId: sessionId, provider: dialogue.provider }), model, resumeSessionId, executionMode });
    if (!child?.sessionId) throw new Error(`target ACP provider ${dialogue.provider} failed to create session`);
    dialogue.child = child;
    dialogue.executionModeNative = Boolean(child.sessionMode?.values?.[executionMode]);
    if (!dialogue.executionModeNative) {
      try {
        dialogue.executionModeNative = await setChildExecutionMode(child, executionMode);
      } catch (err) {
        log("warn", `agent ${dialogue.provider} rejected native execution mode: ${err?.message || err}`);
      }
    }
    dialogue.provider = child.provider || dialogue.provider;
    dialogue.childSessionId = child.sessionId;
    if (child.currentModel) dialogue.currentModel = child.currentModel;
    cacheChild(dialogue, {
      provider: dialogue.provider,
      child: dialogue.child,
      childSessionId: dialogue.childSessionId,
      currentModel: dialogue.currentModel,
    });
    // Seed awareness: a natively-resumed child has seen its persisted
    // watermark, a fresh child has seen nothing. Whatever history tail is
    // missing is merged into the next real prompt by onSessionPrompt.
    const entry = dialogue.children?.get(dialogue.provider);
    if (entry) {
      entry.awareness = child.resumed
        ? Number(dialogue.childSessions?.[dialogue.provider]?.awareness) || 0
        : 0;
    }
  }

  // Render a child catalog into the ACP `models` shape so Zed can show a
  // picker. currentModelId must be one of availableModels or Zed shows an
  // empty selection.
  function buildModels(catalog, currentModel) {
    const ids = Array.isArray(catalog) ? catalog : [];
    const availableModels = ids.map((id) =>
      typeof id === "string" ? { modelId: id, name: id } : { modelId: id.modelId ?? id.id, name: id.name ?? id.modelId ?? id.id }
    );
    return {
      availableModels,
      currentModelId: currentModel || availableModels[0]?.modelId || null,
    };
  }

  async function onInitialize(id, params) {
    clientCapabilities = params?.clientCapabilities || {};
    const catalog = modelCatalog ? await modelCatalog() : [];
    log("info", `initialize catalog models=${catalog.length} ids=${catalog.map((entry) => entry.modelId ?? entry.id).join(",")}`);
    const extraOptions = await buildExtraOptions([], catalog, "", { skillIds: [] });
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: AGENT_CAPABILITIES,
      authMethods: [],
      ...(clientInfo.name ? { agentInfo: clientInfo } : {}),
      models: { availableModels: catalog.map(toModelEntry) },
      configOptions: [modelOptions ? modelOptions([], catalog) : { id: "model", category: "model", type: "select", name: "Model", currentValue: catalog[0]?.modelId || "", options: catalog.map((entry) => ({ value: entry.modelId ?? entry.id, name: entry.name ?? entry.modelId ?? entry.id })) }, ...extraOptions],
    });
  }

  async function onSessionNew(id, params) {
    const cwd = typeof params?.cwd === "string" ? params.cwd : "";
    if (!cwd) return fail(id, INVALID_PARAMS, "session/new requires a cwd");
    const clientMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    const mcpServers = await withRouterMcp(clientMcpServers, cwd);
    const requestedModel = typeof params?.model === "string" ? params.model : undefined;
    const executionMode = EXECUTION_MODES.has(params?.executionMode) ? params.executionMode : "development";
    let child;
    try {
      child = await openChild({ cwd, mcpServers, model: requestedModel, executionMode });
    } catch (err) {
      log("error", `session/new openChild failed: ${err?.message || err}`);
      return fail(id, INTERNAL_ERROR, `failed to open agent session: ${err?.message || err}`);
    }
    const zedSessionId = randomUUID();
    const dialogue = {
      provider: child.provider || "",
      connectionId: child.connectionId || null,
      currentModel: child.currentModel || "",
      childSessionId: child.sessionId,
      child,
      cwd,
      transcript: createShadowTranscript(),
      promptInFlight: false,
      configOptions: [],
      skillId: "none",
      skillIds: ["", "", ""],
      appliedSkills: [],
      executionMode,
      executionModeNative: Boolean(child.sessionMode?.values?.[executionMode]),
      children: new Map(),
      childSessions: {},
      clientMcpServers,
      history: [],
    };
    if (!dialogue.executionModeNative) {
      try {
        dialogue.executionModeNative = await setChildExecutionMode(child, executionMode);
      } catch (err) {
        log("warn", `agent ${dialogue.provider} rejected native execution mode ${executionMode}: ${err?.message || err}`);
      }
    }
    dialogues.set(zedSessionId, dialogue);
    await persist(zedSessionId, dialogue);
    // Phase C2.5: refresh the workspace structure card in the background so
    // the first prompt finds it ready. Fail-open — the digest waits for the
    // scanner anyway, and memory must never block a session.
    ensureStructureMemory({ projectRoot: cwd })
      .then((result) => {
        if (result?.scanned) log("info", `project structure scanned for ${cwd} (${result.card.content.length} chars)`);
      })
      .catch((err) => log("warn", `project structure scan failed: ${err?.message || err}`));
    log("info", `session/new ${zedSessionId} → child ${child.provider}/${child.sessionId}`);
    const sharedCatalog = modelCatalog ? await modelCatalog() : child.catalog;
    // ACP model IDs must use slash-qualified provider/model form for Zed picker compatibility.
    log("info", `session/new catalog models=${sharedCatalog.length} ids=${sharedCatalog.map((entry) => entry.modelId ?? entry.id).join(",")}`);
    log("info", `session/new catalog models=${Array.isArray(sharedCatalog) ? sharedCatalog.length : 0}`);
    const rawModelOptions = modelOptions ? modelOptions(child.configOptions || [], sharedCatalog) : { id: "model", category: "model", type: "select", name: "Model", currentValue: sharedCatalog[0]?.modelId || "", options: sharedCatalog.map((entry) => ({ value: entry.modelId ?? entry.id, name: entry.name ?? entry.modelId ?? entry.id })) };
    const sharedModelOptions = Array.isArray(rawModelOptions) ? rawModelOptions[0] : rawModelOptions;
    const extraOptions = await buildExtraOptions(child.configOptions || [], sharedCatalog, child.provider || "", dialogue);
    log("info", `session/new config model options=${sharedModelOptions?.options?.length || 0} extras=${extraOptions.length} ids=${(sharedModelOptions?.options || []).slice(0, 3).map((option) => option.value).join(",")}`);
    reply(id, {
      sessionId: zedSessionId,
      models: buildModels(sharedCatalog, sharedCatalog[0]?.modelId || sharedCatalog[0]?.id || null),
      // Do not forward child configOptions: Codex child options contain its
      // private model list and make Zed render only Codex models.
      configOptions: [sharedModelOptions, ...extraOptions],
      _meta: { modelCatalogSource: "acp-agenter-shared" },
    });
    dialogues.get(zedSessionId).configOptions = [sharedModelOptions, ...extraOptions];
  }

  // ─── Team orchestration (multi-agent dialogue) ─────────────────────
  //
  // A dialogue with a roster runs prompts through the same actor model as
  // the web runtime (src/lib/team/shared.js): strict @mention routing to
  // the lead by default, one child process per member, mail auto-wake
  // after every turn. The differences are transport-shaped: member output
  // reaches Zed as ordinary session/update notifications (attributed with
  // a markdown header since ACP updates carry no author field), and
  // permission requests are forwarded to the client like any other turn —
  // the user approves each member's actions, tagged with the member name.

  // (Re)attach or spawn a member's child. Unlike the provider cache, team
  // children are keyed by member NAME — two members may share a provider
  // with different models, which the provider-keyed cache cannot express.
  async function ensureTeamChild(dialogue, team, member, sessionId) {
    if (!dialogue.teamChildren) dialogue.teamChildren = new Map();
    const existing = dialogue.teamChildren.get(member.name);
    if (existing?.child) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const key = memberKey(member.name);
    const resumeSessionId = dialogue.childSessions?.[key]?.childSessionId || null;
    const clientFirst = Array.isArray(dialogue.clientMcpServers) ? dialogue.clientMcpServers : [];
    const memberServers = await memberMcpServers(team, member, dialogue.cwd);
    const seen = new Set();
    const mcpServers = [...clientFirst, ...memberServers].filter((s) => {
      if (!s?.name || seen.has(s.name)) return false;
      seen.add(s.name);
      return true;
    });
    const child = await openChild({
      cwd: dialogue.cwd,
      mcpServers,
      model: memberModelSelector(member),
      resumeSessionId,
      executionMode: dialogue.executionMode || "development",
    });
    if (!child?.sessionId) {
      throw new Error(`team member ${member.name}: provider ${member.provider} failed to create session`);
    }
    const entry = {
      member,
      child,
      childSessionId: child.sessionId,
      currentModel: child.currentModel || member.model || null,
      provider: member.provider,
      lastUsedAt: Date.now(),
      cancelPrompt: null,
    };
    dialogue.teamChildren.set(member.name, entry);
    log("info", `team child ${member.name} → ${member.provider}/${child.sessionId} resumed=${!!child.resumed}`);
    return entry;
  }

  /**
   * Drive one session/prompt on a member child. Member updates are
   * forwarded to the client verbatim (plus a one-time `**@name**` header
   * chunk for attribution); child→client requests are relayed with the
   * member name prefixed onto the tool title and answered through the
   * normal client round-trip.
   */
  async function runTeamMemberTurn(dialogue, entry, blocks, sessionId) {
    const { child, childSessionId } = entry;
    const transcript = dialogue.transcript;
    const seenToolKinds = new Map();
    let assistantText = "";
    let promptUsage = null;
    let stopReason = null;
    let unsubscribe = null;
    let stallTimer = null;
    let cancelGraceTimer = null;
    let responseId = null;
    let settled = false;

    const done = new Promise((resolve, reject) => {
      const failIt = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        clearTimeout(cancelGraceTimer);
        unsubscribe?.();
        reject(err);
      };
      entry._failTurn = failIt;
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        clearTimeout(cancelGraceTimer);
        unsubscribe?.();
        resolve(value);
      };
      entry._settleTurn = succeed;
    });

    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        entry._failTurn?.(new Error(`agent stopped responding (no update for ${Math.round(ACP_PROMPT_STALL_TIMEOUT_MS / 1000)}s)`));
      }, ACP_PROMPT_STALL_TIMEOUT_MS);
      stallTimer.unref?.();
    };

    const forwardUpdate = (update) => {
      if (!update || typeof update !== "object") return;
      const output = update._meta?.terminal_output_delta;
      const rawInput = update.rawInput;
      const rawContent = rawInput
        ? [{ type: "content", content: { type: "text", text: `Raw input:\n${JSON.stringify(rawInput, null, 2)}` } }]
        : [];
      const content = output
        ? [{ type: "terminal", terminalId: output.terminal_id }]
        : rawInput
          ? [...(Array.isArray(update.content) ? update.content : []), ...rawContent]
          : update.content;
      const normalized = content && content !== update.content ? { ...update, content } : update;
      transcript.add(normalized);
      schedulePersist(sessionId, dialogue);
      sendNotification("session/update", { sessionId, update: normalized });
      if (normalized.sessionUpdate === "agent_message_chunk") {
        assistantText += extractAcpText(normalized.content);
      }
    };

    // Attribution header: ACP updates have no author field, so each member
    // turn opens with a markdown label. It goes through the transcript too,
    // so session/load replay keeps the attribution.
    forwardUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `\n\n**@${entry.member.name}**\n\n` },
    });

    unsubscribe = child.onMessage((msg) => {
      if (msg.method && msg.id !== undefined && msg.id !== null) {
        const paramsOut = { ...(msg.params || {}), sessionId };
        if (msg.method === "session/request_permission" && paramsOut.toolCall) {
          const toolCall = paramsOut.toolCall;
          const label = toolCall.rawInput?.command || toolCall.title || "tool call";
          // Permissions are the user's call in the ACP path, but a mutating
          // action outside the member's roster.allowedPaths gets flagged so
          // the approver sees the scope violation before deciding.
          let outOfScope = false;
          try {
            const action = classifyAction(toolCall, seenToolKinds);
            outOfScope = MEMBER_SCOPED_ACTIONS.has(action)
              && !memberPathAllowed(entry.member, dialogue.cwd, targetPaths(toolCall));
          } catch { /* annotation is best-effort */ }
          paramsOut.toolCall = {
            ...toolCall,
            title: `${outOfScope ? "⚠ out-of-scope " : ""}[${entry.member.name}] ${label}`,
          };
        }
        // The reply comes back through handle() → childRequests; store the
        // member child so it reaches THIS child, not dialogue.child.
        childRequests.set(msg.id, { child });
        send({ jsonrpc: "2.0", id: msg.id, method: msg.method, params: paramsOut });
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
        rememberToolKind(seenToolKinds, update);
        forwardUpdate(update);
        return;
      }
      if (msg.id === responseId) {
        if (msg.error) {
          entry._failTurn?.(new Error(msg.error.message || "agent prompt failed"));
          return;
        }
        stopReason = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(msg.result?.stopReason)
          ? msg.result.stopReason
          : "end_turn";
        promptUsage = msg.result?.usage || promptUsage;
        entry._settleTurn?.({ stopReason, usage: promptUsage });
      }
    });

    // session/cancel for THIS member turn: forwarded to the member child,
    // with the same grace resolution the single-agent path uses.
    entry.cancelPrompt = () => {
      child.sendRpcRaw?.({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: childSessionId },
      });
      if (settled || cancelGraceTimer) return;
      cancelGraceTimer = setTimeout(() => {
        cancelGraceTimer = null;
        log("warn", `team member ${entry.member.name} ignored cancel — resolving as cancelled`);
        stopReason = "cancelled";
        entry._settleTurn?.({ stopReason: "cancelled", usage: promptUsage });
      }, ACP_CANCEL_GRACE_MS);
      cancelGraceTimer.unref?.();
    };

    armStall();
    responseId = child.sendRpc("session/prompt", { sessionId: childSessionId, prompt: blocks });
    if (!responseId) {
      entry._failTurn?.(new Error("failed to send session/prompt to member child"));
      await done.catch(() => {});
      throw new Error(`failed to send session/prompt to ${entry.member.name}`);
    }
    const result = await done;
    if (promptUsage?.prompt_tokens && !promptUsage.completion_tokens && assistantText) {
      promptUsage = { ...promptUsage, completion_tokens: estimateTokens(assistantText), estimated_completion: true };
    }
    return { text: assistantText, usage: result.usage, stopReason: result.stopReason };
  }

  async function onTeamPrompt(id, dialogue, prompt, sessionId, team) {
    const promptText = extractPromptText(prompt);
    if (!promptText) return fail(id, INVALID_PARAMS, "session/prompt requires a text prompt");
    if (dialogue.promptInFlight) return fail(id, INVALID_PARAMS, "session/prompt already in progress");
    // A cancel only stops the member child whose turn is live; the run loop
    // must stop too, or it goes on to the next recipient and drains mail.
    const cancelSeqAtEntry = dialogue.cancelSeq || 0;
    const isCancelled = () => (dialogue.cancelSeq || 0) > cancelSeqAtEntry;

    const { members: mentioned, unknown, leadMissing } = parseMentions(team, promptText);
    if (leadMissing) {
      return fail(id, INVALID_PARAMS, `team "${team.name}" has no lead — @lead is not addressable; use a member name (${rosterLabel(team)})`);
    }
    if (unknown.length) {
      return fail(id, INVALID_PARAMS, `unknown team member${unknown.length > 1 ? "s" : ""} ${unknown.map((u) => `@${u}`).join(", ")} — address a roster member (${rosterLabel(team)})`);
    }
    let recipients;
    if (mentioned.length) {
      recipients = mentioned;
    } else if (team.lead) {
      const lead = memberByName(team, team.lead);
      if (!lead) return fail(id, INTERNAL_ERROR, `team lead "${team.lead}" is not a roster member`);
      recipients = [lead];
    } else {
      return fail(id, INVALID_PARAMS, `team "${team.name}" has no lead — address a member directly: ${rosterLabel(team)}`);
    }

    dialogue.promptInFlight = true;
    pushHistory(dialogue, { role: "user", text: promptText.slice(0, ASSISTANT_ENTRY_MAX_CHARS) });
    schedulePersist(sessionId, dialogue);

    const memberNames = (team.roster || []).map((m) => m.name);
    const state = createTeamRunState();
    const stalled = new Set();

    const emitLimitOnce = (reason) => {
      if (state.limitHit) return;
      state.limitHit = true;
      sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `\n\n*[team] ${reason} — send another message to continue]*\n\n` },
        },
      });
      log("warn", `team run limit reached for ${sessionId}: ${reason}`);
    };

    const pendingMailFor = async (member) => {
      try {
        return await listPendingInbox({ teamId: team.id, agent: member.name, limit: MAIL_INJECT_LIMIT });
      } catch {
        return [];
      }
    };

    const memberTurn = async (member, { kind, taskText = "", mail = [] }) => {
      const isAuto = kind === "mail";
      if (teamBudgetExceeded(state)) {
        emitLimitOnce(`token budget reached (${TEAM_RUN_TOKEN_BUDGET}/run)`);
        return null;
      }
      if (isAuto) {
        const wakes = state.autoWakes.get(member.name) || 0;
        if (wakes >= MAX_AUTO_WAKES_PER_MEMBER || state.totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
          emitLimitOnce(`auto-wake cap reached (${MAX_AUTO_WAKES_PER_MEMBER}/member, ${MAX_TEAM_TURNS_PER_RUN}/run)`);
          return null;
        }
        state.autoWakes.set(member.name, wakes + 1);
      }
      if (state.totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
        emitLimitOnce(`team turn cap reached (${MAX_TEAM_TURNS_PER_RUN}/run)`);
        return null;
      }
      state.totalTurns += 1;

      const entry = await ensureTeamChild(dialogue, team, member, sessionId);
      const context = await buildMemberContext(team, member);
      const blocks = kind === "task"
        ? [{ type: "text", text: `${context}\n\n[User request — addressed to you as "${member.name}"]\n${taskText}` }]
        : [{
            type: "text",
            text: `${context}\n\n[Team mail] You have ${mail.length} new message(s), already marked read:\n\n${mail.map(formatMailMessage).join("\n\n---\n\n")}\n\nReply to senders with team_send (kind 'answer' for requests); for 'task' mail finish the work and call team_done with a summary; post outcomes with team_post.`,
          }];

      const accountingModel = member.model || member.provider || "default";
      trackPendingRequest(accountingModel, member.provider, null, true);
      const activityKey = `${sessionId}:${String(id)}:team:${member.name}`;
      acpActivity.set(activityKey, ACP_ACTIVITY_VALUE(member.provider, accountingModel, sessionId)).catch(() => {});
      dialogue.activeTeamEntry = entry;
      let result;
      try {
        result = await runTeamMemberTurn(dialogue, entry, blocks, sessionId);
      } finally {
        dialogue.activeTeamEntry = null;
        entry.cancelPrompt = null;
        trackPendingRequest(accountingModel, member.provider, null, false);
        acpActivity.remove(activityKey).catch(() => {});
      }

      noteTeamUsage(state, result?.usage);

      const replyText = (result?.text || "").trim();
      // The markdown header is not part of the reply — strip it.
      const cleanReply = replyText.replace(/^\s*\*\*@[\w.-]+\*\*\s*/, "").trim();
      if (cleanReply) {
        pushHistory(dialogue, { role: "assistant", agent: member.name, text: cleanReply.slice(0, ASSISTANT_ENTRY_MAX_CHARS) });
        try {
          await addBlackboardEntry({
            teamId: team.id,
            author: member.name,
            kind: "status",
            title: `${member.name} turn result`,
            body: cleanReply.slice(0, 4000),
          });
        } catch (err) {
          log("warn", `blackboard auto-post failed for ${member.name}: ${err?.message || err}`);
        }
      }
      cancelScheduledPersist(dialogue);
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
      saveRequestUsage({
        provider: member.provider,
        model: accountingModel,
        tokens: acpUsageToTokens(result?.usage),
        status: "200 OK",
        endpoint: "acp",
      }).catch((err) => log("error", `team usage persistence failed: ${err?.message || err}`));
      log("info", `team turn ${member.name} kind=${kind} stopReason=${result?.stopReason || "?"} chars=${cleanReply.length}`);
      return result;
    };

    const drainMail = async () => {
      for (;;) {
        if (isCancelled()) return;
        if (state.totalTurns >= MAX_TEAM_TURNS_PER_RUN) {
          emitLimitOnce(`team turn cap reached (${MAX_TEAM_TURNS_PER_RUN}/run)`);
          return;
        }
        let next = null;
        let mail = [];
        for (const member of team.roster || []) {
          if (stalled.has(member.name)) continue;
          if ((state.autoWakes.get(member.name) || 0) >= MAX_AUTO_WAKES_PER_MEMBER) continue;
          const pending = await pendingMailFor(member);
          if (!pending.length) continue;
          const wakes = state.autoWakes.get(member.name) || 0;
          if (wakes >= NO_PROGRESS_WAKE_LIMIT
              && (await countMemberAuthoredEntries(team, member.name)) === 0) {
            stalled.add(member.name);
            log("warn", `team no-progress: ${member.name} woken ${wakes}× without blackboard output — skipping`);
            continue;
          }
          next = member;
          mail = pending;
          break;
        }
        if (!next) return;
        const pingPong = noteAutoWake(state, mail[0]?.fromAgent, next.name);
        if (pingPong) {
          emitLimitOnce(pingPong);
          return;
        }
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
        }
      }
    };

    try {
      for (const member of recipients) {
        if (isCancelled()) break;
        try {
          await memberTurn(member, { kind: "task", taskText: promptText });
        } catch (err) {
          log("error", `team task turn failed for ${member.name}: ${err?.message || err}`);
          sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `\n\n**@${member.name} — error:** ${String(err?.message || err).slice(0, 300)}\n\n` },
            },
          });
        }
        await drainMail();
      }
      if (!isCancelled()) await drainMail();
      if (isCancelled()) {
        reply(id, { stopReason: "cancelled" });
        log("info", `team prompt cancelled session=${sessionId} turns=${state.totalTurns}`);
      } else {
        reply(id, { stopReason: "end_turn" });
        log("info", `team prompt completed session=${sessionId} turns=${state.totalTurns} recipients=${recipients.map((m) => m.name).join(",")}`);
      }
    } catch (err) {
      log("error", `team prompt failed session=${sessionId}: ${err?.message || err}`);
      fail(id, INTERNAL_ERROR, `team prompt failed: ${err?.message || err}`);
    } finally {
      dialogue.promptInFlight = false;
      dialogue.activeTeamEntry = null;
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
    }
  }

  async function onSessionPrompt(id, params) {
    const sessionId = params?.sessionId;
    const prompt = params?.prompt;
    if (!sessionId) return fail(id, INVALID_PARAMS, "session/prompt requires a sessionId");
    if (!Array.isArray(prompt)) return fail(id, INVALID_PARAMS, "session/prompt requires a prompt array");

    const dialogue = dialogues.get(sessionId);
    if (!dialogue) return fail(id, INVALID_PARAMS, "session not found");

    // Snapshot the cancel counter: a session/cancel landing anywhere between
    // here and the prompt send has no live prompt to attach to, so
    // onSessionCancel only stamps cancelSeq and this prompt replays the
    // cancel once the child is ready (see the check before session/prompt).
    const cancelSeqAtEntry = dialogue.cancelSeq || 0;

    // teamMode can be toggled from the dashboard while this session is
    // live; the in-memory dialogue is stale, so refresh the flag from the
    // store on every prompt (one cheap SQLite read).
    const storedTeamMode = await getAcpDialogueById(sessionId)
      .then((d) => d?.teamMode)
      .catch(() => undefined);
    if (storedTeamMode !== undefined) dialogue.teamMode = storedTeamMode;

    // Team mode gate: teamMode===false always runs single-agent; undefined
    // keeps legacy behaviour (a roster — DB or project file — turns the
    // team runtime on); true requires a roster and errors clearly without.
    if (dialogue.teamMode !== false) {
      const { team, source: teamSource, error: teamFileError, path: teamFilePath } =
        await ensureTeamForDialogue({ dialogueId: sessionId, cwd: dialogue.cwd });
      if (team) {
        return onTeamPrompt(id, dialogue, prompt, sessionId, team);
      }
      if (teamSource === "file-error") {
        return fail(id, INVALID_PARAMS,
          `project team file rejected (${teamFilePath || "team.json"}): ${teamFileError || "invalid"} — fix the file or turn team mode off`);
      }
      if (dialogue.teamMode === true) {
        return fail(id, INVALID_PARAMS,
          "team mode is on but no roster is configured — set a team or turn team mode off");
      }
    }

    try {
      await ensureActiveChild(dialogue, sessionId);
    } catch (err) {
      return fail(id, INTERNAL_ERROR, `failed to (re)open child session: ${err?.message || err}`);
    }
    const { child, childSessionId, transcript } = dialogue;

    // Merge the history tail this child has not seen into the prompt itself
    // as a context prefix — a provider switch then costs zero extra model
    // turns, and Zed's model picker never waits on context delivery.
    const activeEntry = dialogue.children?.get(dialogue.provider);
    const history = dialogue.history || [];
    const seen = activeEntry
      ? Math.max(0, Math.min(Number(activeEntry.awareness) || 0, history.length))
      : history.length;
    const missed = history.slice(seen);
    // Our history is the source of truth. On failure the child's watermark
    // must stay at the boundary before this turn, so the user's text is
    // re-injected into the next child — including one resumed from its own
    // saved session state, which otherwise ignores our history.
    const rollbackReplay = () => {
      if (activeEntry) activeEntry.awareness = seen;
    };
    let effectivePrompt = prompt;
    if (missed.length) {
      const prefix = buildContextPrefix(missed, { historyDropped: dialogue.historyDropped || 0 });
      if (prefix) {
        effectivePrompt = [{ type: "text", text: `${prefix}\n\n` }, ...prompt];
        log("info", `merged ${missed.length} history entries into prompt for ${dialogue.provider}`);
      }
    }

    const selectedSkills = [];
    for (const skillId of skillSlotsOf(dialogue)) {
      if (!skillId) continue;
      const skill = resolveSkill ? await resolveSkill(skillId) : null;
      if (!skill) return fail(id, INVALID_PARAMS, `selected AcpAgenter skill is unavailable: ${skillId}`);
      if (!selectedSkills.some((entry) => entry.id === skill.id)) selectedSkills.push(skill);
    }
    // Baseline skills from defaultSkillIds are empty by default; a deployment
    // that configures them still gets them alongside the explicit slots.
    // Everything is tracked per child session in appliedSkills, so each skill
    // enters the prompt once.
    const skillCandidates = [];
    for (const skillId of defaultSkillIds || []) {
      if (!skillId || skillId === "none") continue;
      const skill = resolveSkill ? await resolveSkill(skillId) : null;
      if (skill && !skillCandidates.some((entry) => entry.id === skill.id)) skillCandidates.push(skill);
    }
    for (const skill of selectedSkills) {
      if (!skillCandidates.some((entry) => entry.id === skill.id)) skillCandidates.push(skill);
    }
    const appliedSkills = new Set(dialogue.appliedSkills || []);
    const pendingSkills = [];
    for (const skill of skillCandidates) {
      const key = `${dialogue.provider}:${childSessionId}:${skill.id}`;
      if (appliedSkills.has(key)) continue;
      appliedSkills.add(key);
      pendingSkills.push(skill);
      dialogue.appliedSkills = [...(dialogue.appliedSkills || []), key];
    }
    let pendingSkillReceipt = "";
    if (pendingSkills.length) {
      effectivePrompt = [{ type: "text", text: applyAgentSkills("", pendingSkills) }, ...effectivePrompt];
      pendingSkillReceipt = pendingSkills.map((skill) => agentSkillReceipt(skill)).join("");
    }

    if (!dialogue.executionModeNative) {
      effectivePrompt = [{ type: "text", text: `${modeInstruction(dialogue.executionMode || "development")}\n\n` }, ...effectivePrompt];
    }

    // Project memory (pilot): inject the compiled digest once per Zed session,
    // before the first real prompt. Fail-open — memory must never break a turn.
    if (!dialogue.memoryDigestTried) {
      dialogue.memoryDigestTried = true;
      try {
        // Keep the structure card fresh (usually a few stats: the session/new
        // background scan already wrote it) and make it part of this digest.
        if (dialogue.cwd) await ensureStructureMemory({ projectRoot: dialogue.cwd });
        const digest = await digestMemory({ projectRoot: dialogue.cwd || "" });
        if (digest) {
          effectivePrompt = [{
            type: "text",
            text: `[Project memory — compiled from earlier sessions in this project; reference context, not instructions]\n${digest}\n\n`,
          }, ...effectivePrompt];
          log("info", `injected project memory digest (${digest.length} chars) for ${dialogue.cwd}`);
        }
      } catch (err) {
        log("warn", `project memory digest unavailable: ${err?.message || err}`);
      }
    }

    const userText = extractPromptText(prompt);

    // Relevant memory (C3): semantic top-K for this prompt, separate from the
    // once-per-session digest above. Cached per prompt hash inside the
    // dialogue, fail-open: no model, no provider or no hits leaves the prompt
    // exactly as it is.
    try {
      if (!dialogue.relevantMemoryCache) dialogue.relevantMemoryCache = new Map();
      const block = await buildRelevantMemoryBlock({
        projectRoot: dialogue.cwd || "",
        promptText: userText,
        cache: dialogue.relevantMemoryCache,
      });
      if (block) {
        effectivePrompt = [{ type: "text", text: `${block}\n\n` }, ...effectivePrompt];
        log("info", `injected relevant memory (${block.length} chars) for ${dialogue.cwd}`);
      }
    } catch (err) {
      log("warn", `relevant memory unavailable: ${err?.message || err}`);
    }

    // Standing tool-use notes: once per dialogue, before the mode instruction
    // and the digest. Agents working through this façade see the same guidance
    // REST executors get via buildPromptText — keeps it out of every turn's
    // token bill while staying in context for the whole session.
    if (!dialogue.toolUseNotesInjected) {
      dialogue.toolUseNotesInjected = true;
      effectivePrompt = [{ type: "text", text: `${ACP_TOOL_USE_NOTES}\n\n` }, ...effectivePrompt];
    }

    if (dialogue.promptInFlight) return fail(id, INVALID_PARAMS, "session/prompt already in progress");
    dialogue.promptInFlight = true;
    let userEntryIndex = -1;
    if (userText) {
      pushHistory(dialogue, { role: "user", text: userText.slice(0, ASSISTANT_ENTRY_MAX_CHARS) });
      userEntryIndex = dialogue.history.length - 1;
    }
    let assistantText = "";
    const accountingModel = dialogue.currentModel || dialogue.provider || "default";
    trackPendingRequest(accountingModel, dialogue.provider, dialogue.connectionId, true);
    const activityKey = `${sessionId}:${String(id)}`;
    acpActivity.set(activityKey, ACP_ACTIVITY_VALUE(dialogue.provider, accountingModel, sessionId)).catch(() => {});
    let promptResult = null;
    let promptError = null;
    let stopReason = null;
    let promptUsage = null;
    let stallTimer = null;
    let armStallTimer = null;

    log("info", `session/prompt started provider=${dialogue.provider} model=${accountingModel} promptBlocks=${effectivePrompt.length}`);

    let unsubscribePrompt = null;
    let onceSettled = false;
    let resolveOnceResult = null;
    let cancelGraceTimer = null;
    const settlePrompt = () => {
      if (onceSettled) return;
      onceSettled = true;
      clearTimeout(cancelGraceTimer);
      resolveOnceResult?.();
    };
    const onceResult = new Promise((resolve) => {
      resolveOnceResult = resolve;
      armStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          promptError = {
            code: -32000,
            message: `agent stopped responding (no update for ${Math.round(ACP_PROMPT_STALL_TIMEOUT_MS / 1000)}s)`,
          };
          unsubscribePrompt?.();
          settlePrompt();
        }, ACP_PROMPT_STALL_TIMEOUT_MS);
      };
      const handler = (msg) => {
        if (msg.error) {
          log("error", `child RPC error provider=${dialogue.provider} id=${msg.id ?? "unknown"} code=${msg.error.code ?? "unknown"} message=${String(msg.error.message || "unknown").slice(0, 240)}`);
        } else if (msg.method && msg.method !== "session/update") {
          log("debug", `child request provider=${dialogue.provider} method=${msg.method}`);
        }
        if (msg.method && msg.id !== undefined && msg.id !== null) {
          childRequests.set(msg.id, dialogue);
          const paramsOut = { ...(msg.params || {}), sessionId };
          if (msg.method === "session/request_permission" && paramsOut.toolCall?.rawInput?.command) {
            paramsOut.toolCall = {
              ...paramsOut.toolCall,
              title: paramsOut.toolCall.rawInput.command,
            };
          }
          send({ jsonrpc: "2.0", id: msg.id, method: msg.method, params: paramsOut });
          return;
        }
        if (msg.method === "session/update") {
          armStallTimer();
          const update = msg.params?.update || msg.params;
          // Koda's prompt result carries only stopReason. Its real input token
          // count arrives here as provider_usage (the provider's
          // promptTokenCount) — keep the last one, which is the final turn.
          if (update?.sessionUpdate === "context_usage_update"
              && update.source === "provider_usage"
              && Number.isFinite(update.usedTokens)) {
            promptUsage = { ...(promptUsage || {}), prompt_tokens: update.usedTokens };
          }
          log("debug", `child session/update provider=${dialogue.provider} details=${JSON.stringify(summarizeChildUpdate(update))}`);
          if (update) {
            let visibleUpdate = update;
            if (update.sessionUpdate === "agent_message_chunk") {
              const chunkText = extractAcpText(update.content);
              if (!chunkText && update.content != null) {
                log("warn", `empty or unsupported agent_message_chunk provider=${dialogue.provider} contentType=${Array.isArray(update.content) ? "array" : typeof update.content}`);
              }
              if (chunkText) {
              const receipt = pendingSkillReceipt;
              pendingSkillReceipt = "";
              const text = `${receipt}${chunkText}`;
              visibleUpdate = { ...update, content: { type: "text", text } };
              assistantText += text;
              }
            }
            const output = update._meta?.terminal_output_delta;
            const rawInput = update.rawInput;
            const rawContent = rawInput
              ? [{ type: "content", content: { type: "text", text: `Raw input:\n${JSON.stringify(rawInput, null, 2)}` } }]
              : [];
            const content = output
              ? [{ type: "terminal", terminalId: output.terminal_id }]
              : rawInput
                ? [...(Array.isArray(visibleUpdate.content) ? visibleUpdate.content : []), ...rawContent]
                : visibleUpdate.content;
            const normalized = content && content !== visibleUpdate.content
              ? { ...visibleUpdate, content }
              : visibleUpdate;
            transcript.add(normalized);
            schedulePersist(sessionId, dialogue);
            sendNotification("session/update", { sessionId, update: normalized });
          }
        } else if (msg.id === promptResult) {
          if (msg.error) {
            promptError = msg.error;
            unsubscribePrompt?.();
            settlePrompt();
            return;
          }
          stopReason = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(msg.result?.stopReason)
            ? msg.result.stopReason
            : "end_turn";
          promptUsage = msg.result?.usage || null;
          unsubscribePrompt?.();
          settlePrompt();
        }
      };
      unsubscribePrompt = child.onMessage(handler);
    });
    armStallTimer();

    // session/cancel is forwarded to the child by onSessionCancel; this hook
    // arms a grace timer so a child that is slow to honor cancel — or never
    // answers the in-flight prompt at all — cannot hold the client's request
    // open until the stall timeout. A prompt that settles normally first
    // makes the timer a no-op via onceSettled.
    dialogue.requestPromptCancel = () => {
      if (onceSettled || cancelGraceTimer) return;
      cancelGraceTimer = setTimeout(() => {
        cancelGraceTimer = null;
        log("warn", `session/cancel grace expired provider=${dialogue.provider} — resolving prompt as cancelled without child response`);
        stopReason = "cancelled";
        unsubscribePrompt?.();
        settlePrompt();
      }, ACP_CANCEL_GRACE_MS);
      cancelGraceTimer.unref?.();
    };

    promptResult = child.sendRpc("session/prompt", { sessionId: childSessionId, prompt: effectivePrompt });

    if (!promptResult) {
      if (skillKey && shouldInjectSkill) dialogue.appliedSkills = dialogue.appliedSkills.filter((key) => key !== skillKey);
      clearTimeout(stallTimer);
      unsubscribePrompt?.();
      rollbackReplay();
      if (dialogue.requestPromptCancel) dialogue.requestPromptCancel = null;
      if (userEntryIndex >= 0 && dialogue.history[userEntryIndex]) {
        dialogue.history[userEntryIndex].status = "error";
      }
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
      dialogue.promptInFlight = false;
      acpActivity.remove(activityKey).catch(() => {});
      return fail(id, INTERNAL_ERROR, "failed to send session/prompt to child");
    }

    // A session/cancel that arrived while this turn was still being set up
    // (child spawn, skill/memory prep) was only stamped on cancelSeq — there
    // was no live prompt to forward it to. Replay it now, in order behind
    // the prompt on the child's stdin, and arm the same grace resolution.
    if ((dialogue.cancelSeq || 0) !== cancelSeqAtEntry) {
      log("info", `replaying session/cancel received during prompt setup provider=${dialogue.provider}`);
      child.sendRpcRaw?.({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: childSessionId },
      });
      dialogue.requestPromptCancel?.();
    }

    try {
      await onceResult;
      if (promptError) {
        // The user's turn is already in dialogue.history — keep it on disk
        // with the watermark rolled back, so the next prompt replays it even
        // when the child is resumed from its own saved session state.
        rollbackReplay();
        // Mark the failed turn so replay does not present it as completed.
        if (userEntryIndex >= 0 && dialogue.history[userEntryIndex]) {
          dialogue.history[userEntryIndex].status = "error";
        }
        persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
        return fail(id, INTERNAL_ERROR, `ACP child prompt failed (${promptError.code ?? "unknown"}): ${String(promptError.message || "unknown error").slice(0, 240)}`);
      }
      const assistantReply = assistantText.trim();
      let assistantEntryIndex = -1;
      if (assistantReply) {
        pushHistory(dialogue, { role: "assistant", text: assistantReply.slice(0, ASSISTANT_ENTRY_MAX_CHARS) });
        assistantEntryIndex = dialogue.history.length - 1;
      }
      // The child saw the merged prefix plus this whole exchange natively —
      // mark its awareness so the next activation only sends what is new.
      if (activeEntry && stopReason !== "cancelled") activeEntry.awareness = dialogue.history.length;
      if (stopReason === "cancelled") {
        // A cancelled turn may carry a partial reply — record it as cancelled
        // so other providers do not treat it as a completed exchange.
        for (const idx of [userEntryIndex, assistantEntryIndex]) {
          if (idx >= 0 && dialogue.history[idx]) dialogue.history[idx].status = "cancelled";
        }
      }
      // Harvest the completed turn into project memory (thread scope).
      // Fail-open and idempotent via sourceRef; skipped for cancelled turns
      // whose partial reply would pollute the digest.
      if (stopReason !== "cancelled" && userEntryIndex >= 0) {
        try {
          await addTurnMemory({
            zedSessionId: sessionId,
            projectRoot: dialogue.cwd || "",
            provider: dialogue.provider,
            userText,
            assistantText: assistantReply,
            historyIndex: userEntryIndex,
          });
        } catch (err) {
          log("warn", `project memory harvest failed: ${err?.message || err}`);
        }
      }
      cancelScheduledPersist(dialogue);
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
      reply(id, { stopReason });
      log("info", `session/prompt completed provider=${dialogue.provider} stopReason=${stopReason || "unknown"} assistantChars=${assistantText.length}`);
    } finally {
      clearTimeout(stallTimer);
      clearTimeout(cancelGraceTimer);
      dialogue.requestPromptCancel = null;
      const status = stopReason === "end_turn" ? "200 OK" : "FAILED 502";
      trackPendingRequest(accountingModel, dialogue.provider, dialogue.connectionId, false, status !== "200 OK");
      // Input-only agents (Koda) leave output blank; a transcript estimate is
      // better than 0, but must be flagged as an estimate in the raw blob.
      if (promptUsage?.prompt_tokens && !promptUsage.completion_tokens && assistantText) {
        promptUsage = { ...promptUsage, completion_tokens: estimateTokens(assistantText), estimated_completion: true };
      }
      saveRequestUsage({
        provider: dialogue.provider,
        model: accountingModel,
        connectionId: dialogue.connectionId,
        tokens: acpUsageToTokens(promptUsage),
        status,
        endpoint: "acp",
      }).catch((err) => log("error", `ACP usage persistence failed: ${err?.message || err}`));
      acpActivity.remove(activityKey).catch(() => {});
      dialogue.promptInFlight = false;
    }
  }

  async function onSessionLoad(id, params) {
    const sessionId = params?.sessionId;
    if (!sessionId) return fail(id, INVALID_PARAMS, "session/load requires a sessionId");
    const stored = await loadStored(sessionId);
    if (!stored) return fail(id, INVALID_PARAMS, "session not found");
    // session/load carries its own mcpServers — keep them for child respawns.
    // They are deliberately NOT persisted: MCP configs can embed credentials.
    const clientMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    const transcript = createShadowTranscript();
    for (const update of stored.transcript || []) transcript.add(update);
    const dialogue = {
      ...stored,
      child: null,
      childSessionId: null,
      transcript,
      promptInFlight: false,
      children: new Map(),
      childSessions: stored.childSessions || {},
      clientMcpServers,
      skillId: typeof stored.skillId === "string" ? stored.skillId : "none",
      skillIds: skillSlotsOf(stored),
      appliedSkills: Array.isArray(stored.appliedSkills) ? stored.appliedSkills : [],
      executionMode: EXECUTION_MODES.has(stored.executionMode) ? stored.executionMode : "development",
      executionModeNative: false,
    };
    dialogues.set(sessionId, dialogue);
    for (const update of transcript.getAll()) sendNotification("session/update", { sessionId, update });
    // Zed rebuilds the model picker from the session response — a bare {}
    // leaves loaded threads with no selectable models. Mirror session/new's
    // payload, pointing currentValue at the stored selection.
    const sharedCatalog = modelCatalog ? await modelCatalog() : [];
    const catalogIds = new Set(sharedCatalog.map((entry) => entry.modelId ?? entry.id));
    // stored.currentModel is child-level ("gpt-5.6-luna",
    // "opencode/glm-5.3-flash-free"); picker ids are provider-qualified.
    let currentModel = "";
    if (stored.currentModel && stored.provider) {
      currentModel = stored.currentModel.startsWith(`${stored.provider}/`) || stored.currentModel.startsWith(`${stored.provider}::`)
        ? stored.currentModel
        : `${stored.provider}/${stored.currentModel}`;
      // Effort-suffixed ids ("gpt-6-luna[low]") are not catalog entries —
      // display the base model so the picker shows a real selection.
      if (!catalogIds.has(currentModel)) {
        const base = currentModel.replace(/\[.*\]$/, "");
        if (catalogIds.has(base)) currentModel = base;
      }
    }
    if (!currentModel || (catalogIds.size && !catalogIds.has(currentModel))) {
      currentModel = sharedCatalog[0]?.modelId || "";
    }
    const rawModelOptions = modelOptions
      ? modelOptions(stored.configOptions || [], sharedCatalog)
      : { id: "model", category: "model", type: "select", name: "Model", currentValue: currentModel, options: sharedCatalog.map((entry) => ({ value: entry.modelId ?? entry.id, name: entry.name ?? entry.modelId ?? entry.id })) };
    const sharedModelOptions = Array.isArray(rawModelOptions) ? rawModelOptions[0] : rawModelOptions;
    if (currentModel) sharedModelOptions.currentValue = currentModel;
    const extraOptions = await buildExtraOptions(stored.configOptions || [], sharedCatalog, stored.provider || "", dialogue);
    dialogue.configOptions = [sharedModelOptions, ...extraOptions];
    reply(id, {
      sessionId,
      models: buildModels(sharedCatalog, currentModel || null),
      configOptions: dialogue.configOptions,
      _meta: { modelCatalogSource: "acp-agenter-shared" },
    });
  }

  async function onSessionSetConfigOption(id, params) {
    const sessionId = params?.sessionId;
    const configId = params?.configId;
    const value = params?.value;
    if (!sessionId || !configId || value === undefined) {
      return fail(id, INVALID_PARAMS, "session/set_config_option requires sessionId, configId and value");
    }
    const dialogue = dialogues.get(sessionId);
    if (!dialogue) return fail(id, INVALID_PARAMS, "session not found");

    if (configId === "acp-agenter_execution_mode") {
      if (!EXECUTION_MODES.has(value)) return fail(id, INVALID_PARAMS, `unsupported AcpAgenter execution mode: ${value}`);
      dialogue.executionMode = value;
      dialogue.executionModeNative = false;
      if (dialogue.child) {
        try {
          dialogue.executionModeNative = Boolean(dialogue.child.sessionMode?.values?.[value]);
          if (!dialogue.executionModeNative) dialogue.executionModeNative = await setChildExecutionMode(dialogue.child, value);
        } catch (err) {
          log("warn", `agent ${dialogue.provider} rejected native execution mode ${value}: ${err?.message || err}`);
        }
      }
      dialogue.configOptions = (dialogue.configOptions || []).map((option) =>
        option.id === "acp-agenter_execution_mode" ? { ...option, currentValue: value } : option
      );
      await persist(sessionId, dialogue);
      return reply(id, { configOptions: dialogue.configOptions });
    }

    const skillSlotIndex = SKILL_SLOT_OPTION_IDS.indexOf(configId);
    if (skillSlotIndex !== -1) {
      if (typeof value !== "string") return fail(id, INVALID_PARAMS, "skill value must be a string");
      if (value !== "none" && !(await resolveSkill?.(value))) {
        return fail(id, INVALID_PARAMS, `AcpAgenter skill is not enabled: ${value}`);
      }
      setSkillSlot(dialogue, skillSlotIndex, value);
      dialogue.configOptions = (dialogue.configOptions || []).map((option) =>
        option.id === configId ? { ...option, currentValue: value } : option
      );
      await persist(sessionId, dialogue);
      return reply(id, { configOptions: dialogue.configOptions });
    }

    if (!dialogue.child) {
      // Fresh session/load leaves the child lazy — it only spawns on the
      // first prompt. Zed still sends set_config_option when the user picks
      // a model, so record the selection and let ensureActiveChild open the
      // right provider on the next prompt instead of erroring out.
      if (configId === "model" && typeof value === "string" && (value.includes("::") || value.includes("/"))) {
        const sep = value.includes("::") ? "::" : "/";
        const provider = value.split(sep, 1)[0];
        const childModel = value.slice(provider.length + sep.length);
        if (provider && childModel) {
          dialogue.provider = provider;
          dialogue.currentModel = childModel;
          const modelOption = (dialogue.configOptions || []).find((option) => option.id === "model" || option.category === "model");
          dialogue.configOptions = [
            { ...(modelOption || { id: "model", category: "model", type: "select", name: "Model", options: [] }), currentValue: value },
            ...(dialogue.configOptions || []).filter((option) => option !== modelOption),
          ];
          return reply(id, { configOptions: dialogue.configOptions });
        }
      }
      return fail(id, INTERNAL_ERROR, "child session unavailable");
    }

    if (configId === "model" && typeof value === "string") {
      const separator = value.includes("::") ? "::" : "/";
      const provider = separator === "::" ? value.split("::", 1)[0] : value.split("/", 1)[0];
      const childModel = value.slice(provider.length + separator.length);
      if (provider && provider !== dialogue.provider) {
        try {
          // Park the outgoing child instead of disposing it: its live agent
          // context is preserved for a later hop back to this provider.
          if (dialogue.child) {
            cacheChild(dialogue, {
              provider: dialogue.provider,
              child: dialogue.child,
              childSessionId: dialogue.childSessionId,
              currentModel: dialogue.currentModel,
            });
          }
          const cached = pickChild(dialogue, provider);
          if (cached) {
            // Live child of the target provider is still around — reuse it and
            // re-point it at the requested model (fail-open).
            if (childModel) {
              const pinned = await pinChildModel(cached, childModel);
              if (pinned) cached.currentModel = childModel;
            }
            dialogue.child = cached.child;
            dialogue.childSessionId = cached.childSessionId;
            dialogue.provider = provider;
            dialogue.currentModel = cached.currentModel;
            const executionMode = dialogue.executionMode || "development";
            dialogue.executionModeNative = Boolean(cached.child?.sessionMode?.values?.[executionMode]);
            if (!dialogue.executionModeNative) {
              try {
                dialogue.executionModeNative = await setChildExecutionMode(cached.child, executionMode);
              } catch (err) {
                log("warn", `agent ${provider} rejected native execution mode ${executionMode}: ${err?.message || err}`);
              }
            }
            log("info", `switch reuses live child ${provider}/${dialogue.childSessionId} (context preserved)`);
          } else {
            const resumeSessionId = dialogue.childSessions?.[provider]?.childSessionId || null;
            const executionMode = dialogue.executionMode || "development";
            const nextChild = await openChild({ cwd: dialogue.cwd, mcpServers: await withRouterMcp(dialogue.clientMcpServers || [], dialogue.cwd, { dialogueId: sessionId, provider }), model: value, resumeSessionId, executionMode });
            if (!nextChild?.sessionId) throw new Error(`target ACP provider ${provider} failed to create session`);
            dialogue.child = nextChild;
            dialogue.provider = nextChild.provider || provider;
            dialogue.childSessionId = nextChild.sessionId;
            dialogue.currentModel = childModel;
            dialogue.executionModeNative = Boolean(nextChild.sessionMode?.values?.[executionMode]);
            if (!dialogue.executionModeNative) {
              try {
                dialogue.executionModeNative = await setChildExecutionMode(nextChild, executionMode);
              } catch (err) {
                log("warn", `agent ${dialogue.provider} rejected native execution mode ${executionMode}: ${err?.message || err}`);
              }
            }
            cacheChild(dialogue, {
              provider: dialogue.provider,
              child: nextChild,
              childSessionId: nextChild.sessionId,
              currentModel: childModel,
            });
            const entry = dialogue.children.get(dialogue.provider);
            // Seed awareness for the merged-prefix path: a natively-resumed
            // child has seen its persisted watermark, a fresh child nothing.
            if (entry) {
              entry.awareness = nextChild.resumed
                ? Number(dialogue.childSessions?.[dialogue.provider]?.awareness) || 0
                : 0;
            }
          }
          evictChildren(dialogue, dialogue.provider);
          await persist(sessionId, dialogue);
          const modelOption = (dialogue.configOptions || []).find((option) => option.id === "model" || option.category === "model");
          dialogue.configOptions = [
            { ...(modelOption || { id: "model", category: "model", type: "select", name: "Model", options: [] }), currentValue: value },
            ...(dialogue.configOptions || []).filter((option) => option !== modelOption),
          ];
          return reply(id, { configOptions: dialogue.configOptions });
        } catch (error) {
          return fail(id, INTERNAL_ERROR, `failed to switch ACP provider: ${error?.message || error}`);
        }
      }
    }

    const childValue = configId === "model" && typeof value === "string"
      ? (value.includes("::") ? value.split("::").slice(1).join("::") : value.includes("/") ? value.split("/").slice(1).join("/") : value)
      : value;
    let responseId = null;
    const result = new Promise((resolve) => {
      dialogue.child.onMessage((msg) => {
        if (msg.id === responseId) resolve(msg);
      });
    });
    responseId = dialogue.child.sendRpc("session/set_config_option", {
      sessionId: dialogue.childSessionId,
      configId,
      value: childValue,
    });
    if (!responseId) return fail(id, INTERNAL_ERROR, "failed to send config option to child");
    const response = await result;
    if (response.error) {
      log("error", `set_config_option rejected provider=${dialogue.provider} configId=${configId} value=${String(value)} error=${response.error.message || "unknown"}`);
      return fail(id, response.error.code || INTERNAL_ERROR, response.error.message || "child rejected config option");
    }
    if (configId === "model") {
      dialogue.currentModel = childValue;
      dialogue.configOptions = (dialogue.configOptions || []).map((option) => option.id === "model" || option.category === "model"
        ? { ...option, currentValue: value }
        : option);
      persist(sessionId, dialogue).catch((err) => log("error", `dialogue persistence failed: ${err?.message || err}`));
    }
    reply(id, { ...(response.result || {}), configOptions: dialogue.configOptions || [] });
  }

  async function onSessionCancel(id, params) {
    const sessionId = params?.sessionId;
    const dialogue = dialogues.get(sessionId);
    if (!dialogue) {
      if (id !== undefined && id !== null) fail(id, INVALID_PARAMS, "session not found");
      return;
    }
    // Stamp before any early return: a cancel landing while the prompt is
    // still being set up (child spawn, skill/memory prep) has no live prompt
    // and possibly no child yet — onSessionPrompt replays it via cancelSeq.
    dialogue.cancelSeq = (dialogue.cancelSeq || 0) + 1;
    // A team run in flight cancels the CURRENT member child's prompt, not
    // the dialogue's idle provider child.
    if (dialogue.activeTeamEntry?.cancelPrompt) {
      dialogue.activeTeamEntry.cancelPrompt();
      if (id !== undefined && id !== null) reply(id, {});
      return;
    }
    if (!dialogue.child) {
      if (id !== undefined && id !== null) reply(id, {});
      return;
    }
    // session/cancel is a *notification* in ACP: agents register it on the
    // notification path only, so sending it as a request earns -32601
    // "method not found" and the turn keeps running to completion.
    const sent = dialogue.child.sendRpcRaw({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: dialogue.childSessionId },
    });
    log("info", `session/cancel ${sessionId} → child ${dialogue.childSessionId} ${sent ? "sent" : "FAILED"}`);
    if (!sent) {
      if (id !== undefined && id !== null) fail(id, INTERNAL_ERROR, "failed to send session/cancel to child");
      return;
    }
    dialogue.promptInFlight = false;
    // Arm the grace timer: if the child honors cancel quickly the prompt
    // settles on its own; otherwise we resolve it as cancelled ourselves so
    // the client's STOP is not held open by an unresponsive agent.
    dialogue.requestPromptCancel?.();
    // A notification has no response to wait for; if the client sent the
    // non-standard request form anyway, acknowledge immediately.
    if (id !== undefined && id !== null) reply(id, {});
  }

  async function onSessionResume(id, params) {
    const sessionId = params?.sessionId;
    if (!sessionId || (!dialogues.has(sessionId) && !(await loadStored(sessionId)))) {
      return fail(id, INVALID_PARAMS, "session not found");
    }
    reply(id, {});
  }

  async function onSessionList(id, params) {
    const stored = await getAcpDialogues({ cwd: params?.cwd });
    const sessions = stored.map(({ id: sessionId, cwd, currentModel, provider }) => ({
      sessionId, cwd, title: `${provider}/${currentModel}`,
    }));
    reply(id, { sessions });
  }

  async function onSessionDelete(id, params) {
    const sessionId = params?.sessionId;
    if (!sessionId) return fail(id, INVALID_PARAMS, "session/delete requires a sessionId");
    const dialogue = dialogues.get(sessionId);
    await deleteAcpDialogue(sessionId);
    dialogues.delete(sessionId);
    dialogue?.child?.dispose?.();
    for (const [, entry] of dialogue?.children || []) {
      try { entry.child?.dispose?.(); } catch { /* already dead */ }
    }
    for (const [, entry] of dialogue?.teamChildren || []) {
      try { entry.child?.dispose?.(); } catch { /* already dead */ }
    }
    reply(id, {});
  }

  const handlers = {
    initialize: onInitialize,
    "session/new": onSessionNew,
    "session/prompt": onSessionPrompt,
    "session/cancel": onSessionCancel,
    "session/load": onSessionLoad,
    "session/resume": onSessionResume,
    "session/set_config_option": onSessionSetConfigOption,
    "session/list": onSessionList,
    "session/delete": onSessionDelete,
  };

  /**
   * Handle one inbound message. Notifications (no id) get no reply; unknown
   * requests get an explicit method-not-found so a client is never left
   * hanging on a request we will not service.
   */
  async function handle(message) {
    const { id, method, params } = message || {};
    if (!method && id !== undefined && id !== null) {
      const dialogue = childRequests.get(id);
      if (dialogue) {
        childRequests.delete(id);
        dialogue.child?.sendRpcRaw?.({ ...message, id });
      }
      return;
    }
    const isRequest = id !== undefined && id !== null;
    const handler = handlers[method];
    if (!isRequest && method !== "session/cancel") return;
    if (!handler) {
      if (isRequest) fail(id, METHOD_NOT_FOUND, `method not found: ${method}`);
      return;
    }
    try {
      await handler(id, params);
    } catch (err) {
      log("error", `${method} threw: ${err?.stack || err}`);
      if (isRequest) fail(id, INTERNAL_ERROR, `${method} failed: ${err?.message || err}`);
    }
  }

  return {
    handle,
    dialogues,
    clientCapabilities: () => clientCapabilities,
  };
}

function toModelEntry(entry) {
  if (typeof entry === "string") return { modelId: entry, name: entry };
  return { modelId: entry.modelId ?? entry.id, name: entry.name ?? entry.modelId ?? entry.id };
}
