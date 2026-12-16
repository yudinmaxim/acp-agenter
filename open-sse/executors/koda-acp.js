/**
 * KodaAcpExecutor — routes completions through the locally installed
 * `koda --acp` binary over the Agent Client Protocol (JSON-RPC 2.0 on stdio).
 *
 * Koda specifics (probed against 1.1.2):
 *   - Binary: `koda`, flag `--acp` (also `--experimental-acp`).
 *   - `session/new` returns `models.availableModels` (provider-qualified ids like
 *     `koda-pro`, `claude-opus-5.5`, ...). No `session/set_model` needed — the
 *     model is pinned via `session/set_config_option { configId: "model" }` like
 *     omp, when the option exists.
 *   - Auth: `koda-auth` or `skip`; we use `skip` (no credential row).
 *   - MCP: http + sse only (no stdio). hostrunner is exposed to koda through
 *     acp-agenter's HTTP MCP proxy when registered as a server.
 *
 * Binary discovery: CLI_KODA_BIN env → known paths → PATH.
 */

import path from "node:path";
import os from "node:os";
import { AcpAgentExecutor } from "./lib/acpBase.js";
import { getAgentProxyConfig } from "../config/agentProxy.js";

const PROVIDER_ID = "koda-acp";
const KODA_DEBUG = ["1", "true", "yes", "on"].includes(String(process.env.KODA_ACP_DEBUG || "").toLowerCase());

export class KodaAcpExecutor extends AcpAgentExecutor {
  constructor() {
    // Per-provider setting wins; env vars are only a legacy fallback. With
    // neither set Koda connects directly (no --proxy flag).
    const kodaProxy = getAgentProxyConfig(PROVIDER_ID)
      || process.env.KODA_PROXY
      || process.env.HTTP_PROXY
      || process.env.HTTPS_PROXY;
    const proxyArgs = kodaProxy ? ["--proxy", kodaProxy] : [];
    super(PROVIDER_ID, {
      exe: "koda",
      args: ["--acp", ...proxyArgs, ...(KODA_DEBUG ? ["--debug"] : [])],
      // Koda only enables session/load when KODA_ACP_SESSION_STORE_DIR is set.
      // acp-agenter does not configure that store, so persisted child ids cannot
      // be resumed even if a CLI version advertises the method differently.
      loadSession: false,
      sessionMode: {
        method: "session/set_mode",
        newSessionParam: "modeId",
        values: { planning: "plan", development: "agent" },
      },
      envVar: "CLI_KODA_BIN",
      extraDirs: [
        path.join(os.homedir(), ".local", "bin"),
        path.join(os.homedir(), ".nvm", "versions", "node", "v24.19.0", "bin"),
      ],
      label: "Koda",
      errorType: "koda_acp_error",
      installHint: "Install with `npm i -g @kodadev/koda-cli` and run `koda` once.",
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
      // Koda publishes no `configOptions` and rejects `configId: "model"` with
      // -32602; effort is a first-class RPC taking { sessionId, effort }. The
      // catalog folds the per-model `reasoning.supportedEfforts` into a
      // `thought_level` option, and this maps that dashboard knob onto the call
      // koda actually implements.
      configOptionMethods: {
        reasoning_effort: {
          method: "session/set_reasoning_effort",
          params: ({ sessionId, value }) => ({ sessionId, effort: value }),
        },
      },
    });
  }
}

export default KodaAcpExecutor;
