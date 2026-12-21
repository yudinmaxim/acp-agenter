// ACP `mcpServers` entry for the built-in agent-team MCP server.
//
// Mirrors memoryTarget(): agents get an http entry pointing at our own
// endpoint with the shared proxy key. `team` and `agent` are baked into the
// URL so the tools know which team the session belongs to and which roster
// member is calling — authorship is resolved server-side from those params.

import { getMcpProxyKey, MCP_PROXY_KEY_HEADER } from "./proxyKey.js";
import { TEAM_MCP_SERVER_NAME } from "../team/mcpServer.js";

export const TEAM_MCP_PROXY_ID = "team";

function envDisabled() {
  return ["0", "false", "off", "no"].includes(
    String(process.env.ACPAGENTER_TEAM_MCP ?? process.env.NINEROUTER_TEAM_MCP ?? "").trim().toLowerCase()
  );
}

function proxyBase() {
  const port = Number(process.env.PORT) || 20128;
  return `http://127.0.0.1:${port}`;
}

/**
 * @param {string} teamId   teams.id the session belongs to
 * @param {string} agent    roster member name (or provider fallback) of this session
 * @returns {object|null}  ACP mcpServers entry, or null when disabled/incomplete
 */
export function teamMcpTarget({ teamId = null, agent = null } = {}) {
  if (envDisabled() || !teamId || !agent) return null;
  const url = new URL(`${proxyBase()}/api/mcp-proxy/${TEAM_MCP_PROXY_ID}`);
  url.searchParams.set("team", teamId);
  url.searchParams.set("agent", agent);
  return {
    type: "http",
    name: TEAM_MCP_SERVER_NAME,
    url: url.toString(),
    headers: [{ name: MCP_PROXY_KEY_HEADER, value: getMcpProxyKey() }],
  };
}
