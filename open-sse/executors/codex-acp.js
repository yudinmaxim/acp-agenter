/**
 * CodexAcpExecutor — routes completions through the locally installed Codex CLI
 * over the Agent Client Protocol.
 *
 * Codex does not speak ACP from its own binary. `codex acp` parses "acp" as a
 * prompt for the interactive TUI and exits with "stdin is not a terminal", so
 * there is no subcommand to spawn. What Codex does ship is `app-server`, and the
 * ACP adapter wraps it (see open-sse/executors/lib/acpAdapter.js).
 *
 * Registered unconditionally: whether the adapter or the CLI is installed is not
 * a reason to hide the provider from the registry, and the spawn error carries
 * the install hint.
 *
 * Credentials are the CLI's own — `codex login` writes ~/.codex/auth.json and the
 * adapter reads it through the spawned process's inherited environment, so this
 * provider stays noAuth and needs no key in the router.
 */

import path from "node:path";
import os from "node:os";
import { AcpAgentExecutor, resolveAgentBin } from "./lib/acpBase.js";
import { resolveInstalledBin } from "./lib/acpStatus.js";

const PROVIDER_ID = "codex-acp";

/**
 * Codex >=0.115 wraps every shell tool in bubblewrap. Inside our container
 * bwrap cannot mount /proc (no userns/mount caps, bind-mounted workspaces),
 * so shell calls fail before launch with "bwrap: Can't mount proc ...".
 *
 * The ACP permission layer is the boundary here, so the adapter gets a
 * per-session config override that disables the inner sandbox. This lives in
 * the child env instead of ~/.codex/config.toml because that directory is a
 * host bind mount shared with the user's own Codex CLI: rewriting it would
 * also disable the host sandbox. `CODEX_CONFIG` is the adapter's documented
 * JSON config override; explicit values from the operator win.
 */
export function codexAcpEnv() {
  const codex = resolveInstalledBin({ envVar: "CLI_CODEX_BIN", exe: "codex" });
  const env = codex ? { CODEX_PATH: codex } : {};

  const raw = process.env.CODEX_CONFIG;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (!("sandbox_mode" in parsed)) {
          env.CODEX_CONFIG = JSON.stringify({ ...parsed, sandbox_mode: process.env.CODEX_SANDBOX_MODE || "danger-full-access" });
        } else {
          env.CODEX_CONFIG = raw;
        }
        return env;
      }
    } catch {
      // Malformed JSON would break the adapter anyway — leave it untouched
      // rather than silently replacing an operator's explicit config.
      env.CODEX_CONFIG = raw;
      return env;
    }
  }
  env.CODEX_CONFIG = JSON.stringify({ sandbox_mode: process.env.CODEX_SANDBOX_MODE || "danger-full-access" });
  return env;
}

export class CodexAcpExecutor extends AcpAgentExecutor {
  constructor() {
    super(PROVIDER_ID, {
      // The bridge speaks ACP on stdio directly — there is no `acp` subcommand
      // to append, so args stay empty.
      exe: "codex-acp",
      args: [],
      adapter: PROVIDER_ID,
      envVar: "CLI_CODEX_ACP_BIN",
      extraDirs: [path.join(os.homedir(), ".local", "bin")],
      label: "Codex",
      errorType: "codex_acp_error",
      installHint:
        "Install the Codex CLI (`npm i -g @openai/codex`), run `codex login`, " +
        "then set up the ACP adapter from the provider card (or set CLI_CODEX_ACP_BIN)",
      // Point the adapter at the user's CLI rather than the copy it bundles,
      // which would otherwise silently lag behind an updated install.
      // Also disable Codex's inner bwrap sandbox (breaks in containers) via
      // CODEX_CONFIG — see codexAcpEnv().
      env: codexAcpEnv,
    });
  }
}

export default CodexAcpExecutor;