// Per-key on/off switches for the MCP servers the router injects itself
// (project memory, sqlang, host runner). Registry servers have their own
// isActive flag; these are the built-ins that have no registry row.
//
// Stored in settings.acpBuiltinMcp — a missing key means enabled, so older
// databases keep the previous always-on behaviour. Env flags
// (ACPAGENTER_*_MCP=0 etc.) remain a second, deployment-level gate.

import { getSettings } from "@/lib/db/repos/settingsRepo.js";

/**
 * @param {"memory"|"sqlang"|"hostrunner"|"godot"|"team"} key
 * @returns {Promise<boolean>} true unless explicitly disabled
 */
export async function isBuiltinMcpEnabled(key) {
  try {
    const settings = await getSettings();
    return settings.acpBuiltinMcp?.[key] !== false;
  } catch {
    // A broken settings read must not strip agents of their tools.
    return true;
  }
}
