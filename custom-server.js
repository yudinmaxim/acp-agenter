const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const pkg = require("./package.json");
const { pathToFileURL } = require("url");

let acpWebSocketAttached = false;

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-aag-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-aag-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.ACPAGENTER_PEER_TOKEN = PEER_TOKEN;

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const viaProxy = !!(xff || xRealIp);
    const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
    // Trust forwarding headers only when the TCP peer is a local reverse proxy.
    // Direct/public sockets remain keyed by the unspoofable peer address.
    const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-aag-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-aag-via-proxy"];
    delete req.headers["x-aag-peer-token"];
    req.headers["x-aag-real-ip"] = ip;
    req.headers["x-aag-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-aag-via-proxy"] = "1";
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
    attachAcpWebSocketToServer(server).catch((err) => {
      console.error("[ACP WebSocket] Failed to attach:", err && err.message ? err.message : err);
    });
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

async function attachAcpWebSocketToServer(server) {
  if (acpWebSocketAttached) return;
  acpWebSocketAttached = true;

  try {
    const { attachAcpWebSocket } = await import(pathToFileURL(path.join(__dirname, "open-sse", "acp", "websocket.js")).href);
    const acpProviders = await import(pathToFileURL(path.join(__dirname, "open-sse", "acp", "providers.js")).href);
    const { getDisabledModels } = await import(pathToFileURL(path.join(__dirname, "src", "lib", "disabledModelsDb.js")).href);
    const { getSettings } = await import(pathToFileURL(path.join(__dirname, "src", "lib", "localDb.js")).href);
    const { getProviderAlias } = await import(pathToFileURL(path.join(__dirname, "src", "shared", "constants", "providers.js")).href);
    const { getAllAcpAgentSettings } = await import(pathToFileURL(path.join(__dirname, "src", "lib", "acpAgents.js")).href);
    const { getAgentSkillsState, resolveEnabledAgentSkillById } = await import(pathToFileURL(path.join(__dirname, "src", "lib", "agentSkills.js")).href);
    const { buildMcpProxyTargets } = await import(pathToFileURL(path.join(__dirname, "src", "lib", "mcp", "proxyTargets.js")).href);
    const log = (level, message) => {
      const line = `[ACP WebSocket] ${message}`;
      if (typeof global.__appendConsoleLog === "function") {
        global.__appendConsoleLog(level, line);
      } else {
        const pending = global.__pendingAcpConsoleLogs || (global.__pendingAcpConsoleLogs = []);
        pending.push({ level, message: line });
        if (pending.length > 100) pending.shift();
      }
      process.stderr.write(`[${level.toUpperCase()}] ${line}\n`);
    };
    // Same dispatcher as open-sse/acp/dev-server.js: multi-provider routing,
    // parked children, dialogue persistence, merged history prefixes.
    const discoveredProviderIds = acpProviders.discoverInstalledAcpProviderIds();
    const { openChild: dispatchAcpChild, modelCatalog: baseModelCatalog, providerIds } = acpProviders.createAcpProviders({ providerIds: discoveredProviderIds, log });

    const openChild = async (request) => {
      const [agentSettings, routerSettings] = await Promise.all([getAllAcpAgentSettings(), getSettings()]);
      const globallyDisabled = new Set((routerSettings.disabledProviders || []).map((id) => String(id).toLowerCase()));
      const selector = String(request.model || "default");
      const providerId = selector.split(/\/|::/, 1)[0];
      const explicitProvider = providerIds.includes(providerId) ? providerId : null;
      const targetProvider = explicitProvider || providerIds.find((id) => agentSettings[id]?.enabled !== false && !globallyDisabled.has(id.toLowerCase()));
      if (!targetProvider) throw new Error("No ACP providers are enabled");
      if (globallyDisabled.has(targetProvider.toLowerCase())) {
        throw new Error(`Provider ${targetProvider} is disabled in AcpAgenter`);
      }
      if (agentSettings[targetProvider]?.enabled === false) {
        throw new Error(`ACP provider ${targetProvider} is disabled`);
      }
      // Proxy is per agent, never global: empty setting means direct egress.
      const { setAgentProxyConfig } = await import(
        pathToFileURL(path.join(__dirname, "open-sse", "config", "agentProxy.js")).href
      );
      setAgentProxyConfig(targetProvider, agentSettings[targetProvider]?.proxyUrl || null);
      const routedRequest = explicitProvider
        ? request
        : { ...request, model: selector === "default" ? targetProvider : `${targetProvider}/${selector}` };
      let sharedMcpServers = [];
      try {
        sharedMcpServers = await buildMcpProxyTargets();
      } catch (err) {
        log("warn", `shared MCP registry unavailable for ${targetProvider}: ${err?.message || err}`);
      }
      const requestedMcpServers = Array.isArray(routedRequest.mcpServers) ? routedRequest.mcpServers : [];
      const sharedNames = new Set(sharedMcpServers.map((server) => server.name).filter(Boolean));
      const clientMcpServers = requestedMcpServers.filter((server) => {
        if (!server?.name || !sharedNames.has(server.name)) return true;
        log("warn", `ACP MCP name collision provider=${targetProvider} name=${server.name}; using the AcpAgenter registry entry`);
        return false;
      });
      const mcpServers = [...sharedMcpServers, ...clientMcpServers];
      log("info", `opening ACP provider=${targetProvider} sharedMcp=${sharedMcpServers.length} clientMcp=${clientMcpServers.length}`);
      return dispatchAcpChild({ ...routedRequest, mcpServers });
    };

    // Dashboard-side picker rules the shared dispatcher doesn't know about:
    // provider on/off switch, per-agent enabledModels, global disabled
    // models, custom display names. Explicit model ids still route — this
    // only shapes what clients are offered.
    const modelCatalog = async () => {
      let settings = {};
      let routerSettings = {};
      let disabled = {};
      try {
        [settings, disabled, routerSettings] = await Promise.all([getAllAcpAgentSettings(), getDisabledModels(), getSettings()]);
      } catch (err) {
        log("warn", `catalog filters unavailable, hiding ACP catalog: ${err && err.message ? err.message : err}`);
        return [];
      }
      const globallyDisabled = new Set((routerSettings.disabledProviders || []).map((id) => String(id).toLowerCase()));
      return baseModelCatalog().flatMap((entry) => {
        const modelId = entry.modelId || entry.id || "";
        const sep = modelId.indexOf("/");
        const providerId = sep > 0 ? modelId.slice(0, sep) : modelId;
        const rawId = sep > 0 ? modelId.slice(sep + 1) : null;
        const agent = settings[providerId];
        if (agent?.enabled === false || globallyDisabled.has(providerId.toLowerCase())) return [];
        if (rawId == null) {
          // "(default model)" fallback entry — only when the agent has no
          // explicit enabledModels narrowing the picker.
          return agent?.enabledModels?.length ? [] : [entry];
        }
        if (Array.isArray(agent?.enabledModels) && agent.enabledModels.length && !agent.enabledModels.includes(rawId)) return [];
        const hidden = new Set(disabled[getProviderAlias(providerId)] || []);
        const isHidden = hidden.has(rawId) || hidden.has(rawId.split("/").pop());
        if (isHidden) return [];
        const customName = agent?.modelNames?.[rawId];
        return [customName ? { ...entry, name: customName } : entry];
      });
    };

    const extraOptions = async (_childOptions, _catalog, _providerId, dialogue) => {
      const skills = (await getAgentSkillsState()).filter((skill) => skill.installed && skill.enabled);
      // ACP config options hold one value each, so parallel skill choice is
      // three select slots; the baseline switch decides whether the default
      // skills (host-console) ride along.
      const slotIds = ["acp-agenter_skill", "acp-agenter_skill_2", "acp-agenter_skill_3"];
      const storedSlots = Array.isArray(dialogue?.skillIds) ? dialogue.skillIds : [];
      const slotValue = (index) => {
        const value = storedSlots[index];
        if (typeof value === "string" && value && value !== "none") return value;
        if (index === 0 && typeof dialogue?.skillId === "string" && dialogue.skillId !== "none") {
          return dialogue.skillId;
        }
        return "none";
      };
      const skillOptions = [
        { value: "none", name: "No skill" },
        ...skills.map((skill) => ({ value: skill.id, name: skill.name })),
      ];
      return [{
        id: "acp-agenter_execution_mode",
        category: "mode",
        type: "select",
        name: "Режим запуска",
        currentValue: dialogue?.executionMode || "development",
        options: [
          { value: "planning", name: "Планирование" },
          { value: "development", name: "Разработка" },
        ],
      },
      ...slotIds.map((id, index) => ({
        id,
        category: "skill",
        type: "select",
        name: index === 0 ? "AcpAgenter skill" : `AcpAgenter skill ${index + 1}`,
        currentValue: slotValue(index),
        options: skillOptions,
      })),
      {
        id: "acp-agenter_baseline",
        category: "skill",
        type: "select",
        name: "Default skills (host-console)",
        currentValue: dialogue?.baselineSkills === false ? "off" : "on",
        options: [
          { value: "on", name: "On" },
          { value: "off", name: "Off" },
        ],
      }];
    };

    attachAcpWebSocket(server, {
      openChild,
      modelCatalog,
      extraOptions,
      resolveSkill: resolveEnabledAgentSkillById,
      log,
      clientInfo: { name: "AcpAgenter", version: pkg.version },
    });
    console.error(`[ACP WebSocket] Attached to /api/acp/ws providers=${providerIds.join(",")}`);
  } catch (err) {
    console.error("[ACP WebSocket] Attachment failed:", err && err.message ? err.message : err);
    throw err;
  }
}

if (require.main === module) {
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
