/**
 * Web-initiated prompts for stored ACP dialogues.
 *
 * The dialogue viewer used to be read-only; sending a prompt from the web UI
 * reuses the same AcpAgentServer proxy Zed talks to. A fresh server instance is
 * created per prompt request and restored from SQLite with `session/load`, so
 * the stored `childSessions`/history drive native resume or context replay just
 * like a restarted Zed window. Children are disposed after the turn.
 */

import { createAcpServer } from "open-sse/acp/server.js";
import { createAcpProviders } from "open-sse/acp/providers.js";
import { setAgentProxyConfig } from "open-sse/config/agentProxy.js";
import {
  chooseOption,
  classifyAction,
  decidePermission,
  mergePolicies,
  rememberToolKind,
  targetPaths,
} from "open-sse/executors/lib/acpPermissions.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { getAcpDialogueById } from "@/lib/db/repos/acpDialoguesRepo.js";
import { getDialogueProviderInfo } from "@/lib/acpDialogueInfo.js";
import { getAllAcpAgentSettings } from "@/lib/acpAgents";
import { getSettings } from "@/lib/localDb";
import { resolveEnabledAgentSkillById } from "@/lib/agentSkills";

const PROMPT_LOCKS = "__aagDialoguePromptLocks";
// Same process-wide lock store pattern as disabledProviders: Next bundles each
// API route separately, so a module-level Set would not be shared reliably.
function promptLocks() {
  if (!(PROMPT_LOCKS in globalThis) || !(globalThis[PROMPT_LOCKS] instanceof Set)) {
    globalThis[PROMPT_LOCKS] = new Set();
  }
  return globalThis[PROMPT_LOCKS];
}

function httpError(message, status) {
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

function toServerLogger(log) {
  return {
    info: (...args) => log("info", args.join(" ")),
    warn: (...args) => log("warn", args.join(" ")),
    debug: (...args) => log("debug", args.join(" ")),
  };
}

/**
 * Shared provider gate for web-initiated prompts: the provider must be a
 * registered, enabled, installed ACP agent. Throws httpError otherwise.
 */
async function assertAcpProviderUsable(providerId, { settings, agentSettings }) {
  const info = getDialogueProviderInfo(providerId);
  if (!info?.registered || !info.isAcp) {
    throw httpError(`Provider “${providerId}” is not a registered ACP agent`, 400);
  }
  const globallyDisabled = new Set(
    (settings.disabledProviders || []).map((id) => String(id).toLowerCase()),
  );
  if (info.disabled || globallyDisabled.has(String(providerId).toLowerCase())) {
    throw httpError(`ACP provider ${providerId} is disabled`, 409);
  }
  if (agentSettings[providerId]?.enabled === false) {
    throw httpError(`ACP provider ${providerId} is disabled`, 409);
  }
  if (info.installed !== true) {
    throw httpError(`ACP agent ${info.label || providerId} is not installed on this machine`, 409);
  }
  return info;
}

function mergedPolicyFor(providerId, settings) {
  const byProvider = settings.acpPermissionsByProvider || {};
  const canonical = resolveProviderAlias(providerId);
  const providerPolicy = byProvider[providerId] || (canonical !== providerId ? byProvider[canonical] : null);
  return mergePolicies(settings.acpPermissions, providerPolicy);
}

/**
 * Validate a dialogue and build the ACP runtime needed to prompt it.
 * Acquires a per-dialogue lock; callers MUST call `release()` when done.
 *
 * @param {string} dialogueId
 * @param {{ log?: (level: string, msg: string) => void }} [options]
 */
export async function prepareDialoguePromptRun(dialogueId, { log = () => {} } = {}) {
  const stored = await getAcpDialogueById(dialogueId);
  if (!stored) throw httpError("dialogue not found", 404);
  if (!stored.provider) throw httpError("dialogue has no provider", 400);

  const providerId = stored.provider;
  const [settings, agentSettings] = await Promise.all([getSettings(), getAllAcpAgentSettings()]);
  await assertAcpProviderUsable(providerId, { settings, agentSettings });

  const locks = promptLocks();
  if (locks.has(dialogueId)) {
    throw httpError("a prompt is already running for this dialogue", 409);
  }
  locks.add(dialogueId);
  const release = () => locks.delete(dialogueId);

  try {
    setAgentProxyConfig(providerId, agentSettings[providerId]?.proxyUrl || null);
    const providers = createAcpProviders({ providerIds: [providerId], log });
    return {
      openChild: providers.openChild,
      modelCatalog: providers.modelCatalog,
      resolveSkill: resolveEnabledAgentSkillById,
      policy: mergedPolicyFor(providerId, settings),
      log,
      release,
    };
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * Team variant: validates every roster member's provider and builds one
 * ACP dispatcher covering all of them. `openChild` routes by the
 * `provider/model` selector the runtime passes per member; `getPolicy`
 * resolves the merged permission policy for a given provider.
 */
export async function prepareTeamPromptRun(dialogueId, { team, log = () => {} } = {}) {
  const stored = await getAcpDialogueById(dialogueId);
  if (!stored) throw httpError("dialogue not found", 404);
  const roster = Array.isArray(team?.roster) ? team.roster : [];
  if (!roster.length) throw httpError("team roster is empty", 400);
  const providerIds = [...new Set(roster.map((m) => m.provider).filter(Boolean))];
  if (!providerIds.length) throw httpError("team roster has no providers", 400);

  const [settings, agentSettings] = await Promise.all([getSettings(), getAllAcpAgentSettings()]);
  for (const providerId of providerIds) {
    await assertAcpProviderUsable(providerId, { settings, agentSettings });
  }

  const locks = promptLocks();
  if (locks.has(dialogueId)) {
    throw httpError("a prompt is already running for this dialogue", 409);
  }
  locks.add(dialogueId);
  const release = () => locks.delete(dialogueId);

  try {
    for (const providerId of providerIds) {
      setAgentProxyConfig(providerId, agentSettings[providerId]?.proxyUrl || null);
    }
    const providers = createAcpProviders({ providerIds, log });
    return {
      team,
      openChild: providers.openChild,
      getPolicy: (providerId) => mergedPolicyFor(providerId, settings),
      log,
      release,
    };
  } catch (err) {
    release();
    throw err;
  }
}

function disposeDialogue(acp, sessionId) {
  const dialogue = acp?.dialogues?.get(sessionId);
  if (!dialogue) return;
  if (dialogue.persistTimer) {
    clearTimeout(dialogue.persistTimer);
    dialogue.persistTimer = null;
  }
  const children = new Set();
  for (const entry of dialogue.children?.values?.() || []) children.add(entry?.child);
  if (dialogue.child) children.add(dialogue.child);
  for (const child of children) {
    try { child?.dispose?.(); } catch { /* already dead */ }
  }
}

/**
 * Drive one prompt through an ACP server for an existing stored dialogue.
 *
 * Emits `{ type: "chunk", text }` for streamed assistant text and returns the
 * final ACP result (`{ stopReason, usage }`). `openChild`/`modelCatalog` are
 * injectable so tests can run against a scripted fake agent.
 */
export async function runAcpDialoguePrompt({
  dialogueId,
  text,
  openChild,
  modelCatalog,
  resolveSkill,
  policy,
  onEvent = () => {},
  log = () => {},
}) {
  if (!dialogueId) throw httpError("dialogue id is required", 400);
  const promptText = typeof text === "string" ? text.trim() : "";
  if (!promptText) throw httpError("prompt text is required", 400);

  const stored = await getAcpDialogueById(dialogueId);
  if (!stored) throw httpError("dialogue not found", 404);

  const seenToolKinds = new Map();
  const serverLog = toServerLogger(log);
  let acp = null;
  let loadId = null;
  let promptId = null;
  let resolveLoad;
  let rejectLoad;
  let resolvePrompt;
  let rejectPrompt;
  let collecting = false;

  const loadPromise = new Promise((resolve, reject) => {
    resolveLoad = resolve;
    rejectLoad = reject;
  });
  const promptPromise = new Promise((resolve, reject) => {
    resolvePrompt = resolve;
    rejectPrompt = reject;
  });

  const replyToChildRequest = (frame) => {
    const base = { jsonrpc: "2.0", id: frame.id };
    let reply;
    if (frame.method === "session/request_permission") {
      const toolCall = frame.params?.toolCall || {};
      const action = classifyAction(toolCall, seenToolKinds);
      const paths = targetPaths(toolCall);
      const decided = decidePermission({
        action,
        paths,
        policy,
        workspaceCwd: stored.cwd || "",
        log: serverLog,
      });
      const option = chooseOption(frame.params?.options, decided.value);
      reply = option
        ? { ...base, result: { outcome: { outcome: "selected", optionId: option.optionId } } }
        : { ...base, result: { outcome: { outcome: "cancelled" } } };
      log("info", `permission ${action}=${decided.value} option=${option?.optionId || "cancelled"} dialogue=${dialogueId}`);
    } else {
      // The web client implements no fs/terminal channel; answer explicitly so
      // a child request can never block the turn.
      reply = { ...base, error: { code: -32601, message: `client method not supported: ${frame.method}` } };
    }
    Promise.resolve(acp?.handle(reply)).catch((err) => {
      log("warn", `failed to answer child request ${frame.method}: ${err?.message || err}`);
    });
  };

  const write = (frame) => {
    if (!frame || typeof frame !== "object") return;
    if (frame.id !== undefined && frame.id !== null && !frame.method) {
      if (frame.id === loadId) {
        if (frame.error) rejectLoad(new Error(frame.error.message || "failed to load dialogue"));
        else resolveLoad(frame.result || {});
        return;
      }
      if (frame.id === promptId) {
        if (frame.error) rejectPrompt(new Error(frame.error.message || "agent prompt failed"));
        else resolvePrompt(frame.result || {});
        return;
      }
      return;
    }
    if (frame.method && frame.id !== undefined && frame.id !== null) {
      replyToChildRequest(frame);
      return;
    }
    if (frame.method === "session/update") {
      const update = frame.params?.update || frame.params;
      if (!update || typeof update !== "object") return;
      rememberToolKind(seenToolKinds, update);
      if (!collecting) return; // session/load replay — history is already in the UI
      if (update.sessionUpdate === "agent_message_chunk") {
        const chunk = contentText(update.content);
        if (chunk) onEvent({ type: "chunk", text: chunk });
      }
    }
  };

  acp = createAcpServer({
    write,
    openChild,
    modelCatalog: modelCatalog || (() => []),
    resolveSkill,
    log,
  });

  try {
    const initId = 1;
    await acp.handle({
      jsonrpc: "2.0",
      id: initId,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {} },
    });

    loadId = 2;
    acp.handle({
      jsonrpc: "2.0",
      id: loadId,
      method: "session/load",
      params: { sessionId: dialogueId, cwd: stored.cwd || "", mcpServers: [] },
    }).catch((err) => rejectLoad(err));
    await loadPromise;

    collecting = true;
    promptId = 3;
    acp.handle({
      jsonrpc: "2.0",
      id: promptId,
      method: "session/prompt",
      params: { sessionId: dialogueId, prompt: [{ type: "text", text: promptText }] },
    }).catch((err) => rejectPrompt(err));
    const result = await promptPromise;
    return { stopReason: result?.stopReason || "end_turn", usage: result?.usage || null };
  } finally {
    collecting = false;
    disposeDialogue(acp, dialogueId);
  }
}
