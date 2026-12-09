// ACP `mcpServers` entry for sqlang — the Rust CLI that exposes source code
// as SQL-queryable syntax rows (functions, calls, types) over stdio MCP.
//
// Stdio shape matches hostRunnerTarget(): no `type` (agents infer stdio from
// `command`), env as an array of {name, value} — the live ACP union rejects
// an env object with -32603 and kills the whole session.
//
// The binary is resolved, never assumed: ACPAGENTER_SQLANG_BIN/SQLANG_BIN
// wins, then PATH, then nothing — a missing binary simply skips the server
// so sessions keep working on hosts without sqlang installed.

import fs from "node:fs";
import path from "node:path";

export const SQLANG_MCP_SERVER_NAME = "sqlang";

let warnedMissingBinary = false;

function envDisabled() {
  return ["0", "false", "off", "no"].includes(
    String(process.env.ACPAGENTER_SQLANG_MCP ?? process.env.NINEROUTER_SQLANG_MCP ?? "")
      .trim()
      .toLowerCase()
  );
}

function resolveBinary() {
  const configured =
    process.env.ACPAGENTER_SQLANG_BIN ?? process.env.SQLANG_BIN;
  if (configured) {
    return fs.existsSync(configured) ? configured : null;
  }
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "sqlang");
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* unreadable PATH entry — keep looking */
    }
  }
  return null;
}

/**
 * @returns {object|null}  ACP mcpServers entry, or null when disabled/missing
 */
export function sqlangMcpTarget() {
  if (envDisabled()) return null;
  const bin = resolveBinary();
  if (!bin) {
    if (!warnedMissingBinary) {
      warnedMissingBinary = true;
      console.warn(
        "[sqlang] binary not found; set ACPAGENTER_SQLANG_BIN or install sqlang " +
          "to enable the code-query MCP for agents"
      );
    }
    return null;
  }
  return {
    name: SQLANG_MCP_SERVER_NAME,
    command: bin,
    args: ["mcp"],
    // `env` is required by the ACP stdio variant even when empty. Omitting it
    // fails devin's untagged `McpServer` union with -32602 ("data did not match
    // any variant of untagged enum McpServer"), which kills the whole session.
    env: [],
  };
}
