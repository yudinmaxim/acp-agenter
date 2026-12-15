#!/usr/bin/env node
/**
 * Put `sandbox_mode` in the ROOT table of ~/.codex/config.toml.
 *
 * The old entrypoint did `printf 'sandbox_mode = "..."' >> config.toml`. Once
 * the file ends with a `[table]` header (plugins, mcp_servers, ...), TOML reads
 * that trailing key as a member of the last table — Codex never sees a root
 * setting, falls back to its bwrap sandbox, and every shell tool dies with
 * "bwrap: Can't mount proc on /newroot/proc". The grep guard then sees the
 * misplaced key and never repairs it on the next container start.
 *
 * Called by /entrypoint.sh at container start. `~/.codex` is a bind mount, so
 * this runs on every start rather than being baked into the image. An explicit
 * ROOT-level sandbox_mode is left alone; CODEX_SANDBOX_MODE picks the value.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CODEX_SANDBOX_MODE = "danger-full-access";
export const DEFAULT_CONFIG_PATH = "/home/node/.codex/config.toml";

const TABLE_HEADER = /^[ \t]*\[/;
const SANDBOX_KEY = /^[ \t]*sandbox_mode[ \t]*=/;

/**
 * @param {object} [opts]
 * @param {string} [opts.configPath]
 * @param {string} [opts.mode]
 * @returns {{ changed: boolean, reason: "root-explicit" | "inserted" | "repaired" }}
 */
export function ensureCodexSandbox({
  configPath = DEFAULT_CONFIG_PATH,
  mode = process.env.CODEX_SANDBOX_MODE || DEFAULT_CODEX_SANDBOX_MODE,
} = {}) {
  const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const lines = raw.split("\n");

  let inRoot = true;
  let hasRoot = false;
  let removedMisplaced = false;
  const kept = [];
  for (const line of lines) {
    if (TABLE_HEADER.test(line)) inRoot = false;
    if (SANDBOX_KEY.test(line)) {
      if (inRoot) {
        hasRoot = true;
      } else if (line.trim() === `sandbox_mode = "${DEFAULT_CODEX_SANDBOX_MODE}"`) {
        // Exact signature of the old entrypoint's EOF append: it can only be
        // ours when no root-level setting exists. Drop it so the MCP server
        // whose table it landed in stops receiving a bogus env variable.
        removedMisplaced = true;
        continue;
      }
    }
    kept.push(line);
  }

  if (hasRoot) {
    if (removedMisplaced) fs.writeFileSync(configPath, kept.join("\n"));
    return { changed: removedMisplaced, reason: "root-explicit" };
  }

  // Insert BEFORE the first [table] so the key belongs to the root table.
  const headerIndex = kept.findIndex((line) => TABLE_HEADER.test(line));
  const at = headerIndex === -1 ? kept.length : headerIndex;
  kept.splice(at, 0, "# managed by acp-agenter entrypoint (CODEX_SANDBOX_MODE)", `sandbox_mode = ${JSON.stringify(mode)}`, "");
  fs.writeFileSync(configPath, kept.join("\n"));
  return { changed: true, reason: "repaired" };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureCodexSandbox();
  } catch (err) {
    // A broken bind-mounted config must not stop the container from starting;
    // codex-acp also sends the override per session via CODEX_CONFIG.
    console.error(`ensure-codex-sandbox: ${err.message}`);
  }
}
