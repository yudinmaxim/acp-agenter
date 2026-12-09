/**
 * ACP child session factory — creates and handshakes with internal ACP agents.
 *
 * This is the prod implementation of the `openChild` contract used by
 * AcpAgentServer. Given a provider id and workspace/mcp params, it spawns
 * a child agent (codex-acp, opencode-acp, …), runs the ACP handshake
 * (initialize → session/new), and returns a ChildHandle the server can
 * use to route a dialogue.
 *
 * Reuses the ACP client machinery from acpBase.js/acpClientCore.js and
 * the existing executor specs, so there is no protocol duplication.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnAcpChild, createAcpClientCore } from "../executors/lib/acpClientCore.js";
import { resolveSpawnPlan } from "../executors/lib/acpBase.js";
import { agentSpawnCommand } from "../executors/lib/acpCommon.js";
import { collectModelCatalog, currentAgentModel } from "../executors/lib/acpBase.js";
import { getExecutor } from "../executors/index.js";
import { normalizeAcpMcpServers } from "../../src/lib/mcp/acpServers.js";

const PROTOCOL_VERSION = 1;

/**
 * The client may request a cwd that does not exist inside the container
 * (e.g. a host directory that is not bind-mounted). Node's spawn() reports
 * such failures as `spawn <binary> ENOENT`, so a missing cwd was misdiagnosed
 * as a missing agent binary. Validate before spawning and fall back to a
 * real directory; ACP_SPAWN_CWD_FALLBACK lets deployments pin a workspace.
 */
function resolveSpawnCwd(cwd) {
  const candidates = [
    cwd,
    process.env.ACP_SPAWN_CWD_FALLBACK,
    process.cwd(),
    os.homedir(),
    os.tmpdir(),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      if (path.isAbsolute(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* not visible in this container */
    }
  }
  return os.tmpdir();
}

/**
 * @param {object} options
 * @param {string} options.providerId  registry id (e.g. "codex-acp")
 * @param {object} options.spec        ACP spec from executor.acp (exe, envVar, …)
 * @param {(level: string, msg: string) => void} [options.log]
 */
export function createChildFactory({ providerId, spec, resolveContext = async () => ({}), log = () => {} }) {
  const provider = providerId;

  /**
   * Open a live child session with the ACP agent.
   *
   * @param {object} opts
   * @param {string} opts.cwd          workspace directory
   * @param {Array} opts.mcpServers    MCP servers to register in the child session
   * @param {string} [opts.resumeSessionId]  child session id to resume via session/load
   *        instead of opening a fresh session/new. Agents that support loadSession
   *        (codex-acp does) restore full context; unsupported/failed loads fall
   *        back to session/new transparently.
   * @returns {Promise<ChildHandle>}
   */
  async function openChild({ cwd, mcpServers, model = "default", resumeSessionId = null, executionMode = "development" }) {
    // Both session/load and session/new carry `mcpServers`, and every agent
    // deserializes them through the same union. Fill in the required stdio
    // fields once here so a bare `{name, command}` entry cannot take down the
    // whole session on strict agents (devin).
    const normalizedMcpServers = normalizeAcpMcpServers(mcpServers);
    const spawnCwd = resolveSpawnCwd(cwd);
    if (spawnCwd !== cwd) {
      log("warn", `ACP workspace ${cwd} is not visible here; using ${spawnCwd}`);
    }
    const { context = {}, proxyOptions = null } = await resolveContext({ providerId, model, cwd: spawnCwd });
    log("info", `ACP context resolved: ${JSON.stringify({ providerId, model, providerProxyConfigured: proxyOptions?.connectionProxyEnabled === true })}`);
    const { exe, args, envVar, versionsDir, extraDirs, adapter } = spec;

    const { env: resolvedEnv, proxyTrace, bin } = await resolveSpawnPlan({
      acp: spec,
      providerId,
      proxyOptions,
      log: {
        info: (...args) => log("info", args.join(" ")),
        warn: (...args) => log("warn", args.join(" ")),
        debug: (...args) => log("debug", args.join(" ")),
      },
    });
    const env = { ...resolvedEnv };
    if (env.NODE_OPTIONS?.includes("alias-loader.mjs")) delete env.NODE_OPTIONS;
    // Preserve OpenCode session variables. Resume/load needs them to reconnect
    // to an existing agent session; fresh-session isolation belongs in spawn
    // context, not global environment mutation.

    const spawnArgs = args || ["acp"];
    const { cmd, shell } = agentSpawnCommand(bin, spawnArgs);

    const child = spawnAcpChild({
      cmd,
      args: spawnArgs,
      env,
      cwd: spawnCwd,
      shell,
    });
    child.stderr?.on("data", (chunk) => log("debug", `ACP child stderr: ${chunk.toString().trim()}`));

    // spawn() emits 'error' (ENOENT binary, missing cwd, …) and 'exit'
    // asynchronously; without a listener the first one is an unhandled
    // 'error' event that kills the whole server process. Convert both into
    // a rejection raced against the handshake below — a failed child must
    // fail this openChild call, never the ACP server.
    let rejectSpawn;
    const spawnFailed = new Promise((_, reject) => { rejectSpawn = reject; });
    spawnFailed.catch(() => {});
    let handshakeDone = false;
    child.once("error", (err) => {
      log("error", `child spawn failed provider=${providerId}: ${err?.message || err}`);
      rejectSpawn(err);
    });
    child.once("exit", (code, signal) => {
      if (handshakeDone) return;
      log("warn", `child exited during handshake provider=${providerId} code=${code} signal=${signal || "-"}`);
      rejectSpawn(new Error(`child exited during handshake (code=${code} signal=${signal || "-"})`));
    });
    const raceSpawn = (p) => Promise.race([p, spawnFailed]);

    const core = createAcpClientCore({
      child,
      trace: (event, data) => log("debug", `ACP trace ${event}: ${JSON.stringify(data)}`),
    });

    let sessionResult = null;
    let catalog = [];
    let currentModel = null;

    let sessionNewId = null;
    let initializeId = null;
    const onceInitialized = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.id !== initializeId) return;
        if (msg.error) reject(new Error(msg.error.message || "child initialize failed"));
        else resolve(msg.result || {});
      };
      core.onMessage(onMessage);
    });
    const onceSessionNew = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.id === sessionNewId && !sessionResult) {
          if (msg.error) return reject(new Error(msg.error.message || "child session/new failed"));
          sessionResult = msg.result || msg.params?.result;
          catalog = collectModelCatalog(sessionResult);
          currentModel = currentAgentModel(sessionResult);
          resolve();
        }
      };
      core.onMessage(onMessage);
    });

    let sessionId = "";
    let resumed = false;
    try {
    initializeId = core.sendRpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "AcpAgenter", version: "1.0" },
      capabilities: {},
      clientCapabilities: spec.clientCapabilities || {},
    });

    if (!initializeId) throw new Error("failed to send initialize request");
    const initializeResult = await raceSpawn(onceInitialized);
    const supportsLoadSession = spec.loadSession !== false
      && initializeResult?.agentCapabilities?.loadSession === true;

    if (resumeSessionId && supportsLoadSession) {
      const loadId = core.sendRpc("session/load", { sessionId: resumeSessionId, cwd: spawnCwd, mcpServers: normalizedMcpServers });
      if (loadId) {
        const loadResponse = await raceSpawn(new Promise((resolve) => {
          const onMessage = (msg) => {
            if (msg.id !== loadId) return;
            resolve(msg);
          };
          core.onMessage(onMessage);
        }));
        if (!loadResponse?.error) {
          sessionResult = loadResponse.result || {};
          if (!sessionResult.sessionId) sessionResult.sessionId = resumeSessionId;
          catalog = collectModelCatalog(sessionResult);
          currentModel = currentAgentModel(sessionResult);
          resumed = true;
          log("info", `resumed child session ${resumeSessionId} via session/load`);
        } else {
          log("warn", `session/load ${resumeSessionId} failed (${loadResponse.error.message || "unknown"}); falling back to session/new`);
        }
      } else {
        log("warn", `session/load ${resumeSessionId} could not be sent; falling back to session/new`);
      }
    } else if (resumeSessionId) {
      log("info", `agent ${providerId} does not advertise loadSession; opening a fresh child session`);
    }

    if (!sessionResult) {
      const newSessionParams = { cwd: spawnCwd, mcpServers: normalizedMcpServers };
      const nativeMode = spec.sessionMode?.values?.[executionMode];
      if (nativeMode && spec.sessionMode.newSessionParam) {
        newSessionParams[spec.sessionMode.newSessionParam] = nativeMode;
      }
      sessionNewId = core.sendRpc("session/new", newSessionParams);

      if (!sessionNewId) {
        throw new Error("failed to send session/new request");
      }

      await raceSpawn(onceSessionNew);
    }

    sessionId = sessionResult?.sessionId || "";
    if (model && model !== "default") {
      const modelId = model;
      const modelOption = (sessionResult?.configOptions || []).find((option) => option.id === "model" || option.category === "model");
      const supported = (modelOption?.options || []).some((option) => (typeof option === "string" ? option : option.value) === modelId);
      if (supported) {
        const setModelId = core.sendRpc("session/set_config_option", { sessionId, configId: modelOption.id, value: modelId });
        await raceSpawn(new Promise((resolve, reject) => {
          const onMessage = (msg) => {
            if (msg.id !== setModelId) return;
            if (msg.error) reject(new Error(msg.error.message || "child model selection failed"));
            else resolve();
          };
          core.onMessage(onMessage);
        }));
        currentModel = modelId;
      }
    }

    handshakeDone = true;
    } catch (err) {
      try { child.kill(); } catch {}
      throw err;
    }
    return {
      provider,
      connectionId: context.connectionId || null,
      sessionId,
      resumed,
      catalog,
      currentModel,
      configOptions: sessionResult?.configOptions,
      sessionModes: sessionResult?.modes || null,
      sessionMode: spec.sessionMode || null,
      sendRpc: core.sendRpc,
      sendRpcRaw: core.sendRpcRaw,
      onMessage: core.onMessage,
      dispose: core.dispose,
    };
  }

  return { openChild };
}
