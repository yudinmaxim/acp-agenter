// ACP `mcpServers` entry for godot-mcp — a single static Go binary that lets an
// agent work on a Godot 4 project: check GDScript with the project's own Godot,
// run the game and read its errors, step it frame by frame, take screenshots,
// and inspect/edit the open scene through the editor addon (undoable).
//
// Source: https://github.com/OREBRON/godot-mcp
// Requirements: Godot 4.4+ (the addon is needed only for scene/node tools).
// The repository publishes no releases yet, so the binary is resolved, never
// downloaded: ACPAGENTER_GODOT_MCP_BIN wins, then `godot-mcp` on PATH, then the
// entry is skipped and the session keeps working.
//
// Optional env:
//   ACPAGENTER_GODOT_MCP_PROJECT  -> --project <dir> (default: nearest project.godot above the agent's cwd)
//   ACPAGENTER_GODOT_PATH / GODOT_PATH -> GODOT_PATH for the spawned server
//   ACPAGENTER_GODOT_MCP_TOOLS    -> GODOT_MCP_TOOLS tool groups (project,game,scene,node,settings)
//
// Stdio shape matches sqlangMcpTarget(): no `type` (agents infer stdio from
// `command`) and `env` as an array of {name, value} — an env object is rejected
// by the live ACP union with -32603 and takes the whole session down.

import fs from "node:fs";
import path from "node:path";

export const GODOT_MCP_SERVER_NAME = "godot";

let warnedMissingBinary = false;

function envDisabled() {
  return ["0", "false", "off", "no"].includes(
    String(process.env.ACPAGENTER_GODOT_MCP ?? "").trim().toLowerCase()
  );
}

function resolveBinary() {
  const configured = process.env.ACPAGENTER_GODOT_MCP_BIN;
  if (configured) return fs.existsSync(configured) ? configured : null;
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "godot-mcp");
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* unreadable PATH entry — keep looking */
    }
  }
  return null;
}

function targetEnv() {
  const pairs = [];
  const godot = process.env.ACPAGENTER_GODOT_PATH || process.env.GODOT_PATH;
  if (godot) pairs.push({ name: "GODOT_PATH", value: godot });
  const tools = process.env.ACPAGENTER_GODOT_MCP_TOOLS;
  if (tools) pairs.push({ name: "GODOT_MCP_TOOLS", value: tools });
  return pairs;
}

/**
 * @returns {object|null} ACP mcpServers entry, or null when disabled/missing
 */
export function godotMcpTarget() {
  if (envDisabled()) return null;
  const bin = resolveBinary();
  if (!bin) {
    if (!warnedMissingBinary) {
      warnedMissingBinary = true;
      console.warn(
        "[godot] godot-mcp binary not found; set ACPAGENTER_GODOT_MCP_BIN or install " +
          "godot-mcp on PATH to enable Godot tools for agents"
      );
    }
    return null;
  }
  const project = process.env.ACPAGENTER_GODOT_MCP_PROJECT;
  return {
    name: GODOT_MCP_SERVER_NAME,
    command: bin,
    // `env` is required by the ACP stdio variant even when empty.
    args: project ? ["--project", project] : [],
    env: targetEnv(),
  };
}
