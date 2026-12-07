// ACP `mcpServers` entry for the built-in project-memory MCP server.
//
// Mirrors buildMcpProxyTargets(): agents get an http entry pointing at our
// own endpoint with the shared proxy key — never a credential of ours beyond
// that key, and the memory tools themselves are read-mostly (remember is
// redacted on write like every other memory row).
//
// `projectRoot` is baked into the URL as ?project= so the tools default to
// the session's project without the agent having to know the path.

import { getMcpProxyKey, MCP_PROXY_KEY_HEADER } from "./proxyKey.js";
import { MEMORY_MCP_SERVER_NAME } from "../memory/mcpServer.js";

export const MEMORY_MCP_PROXY_ID = "memory";

function envDisabled() {
  return ["0", "false", "off", "no"].includes(
    String(process.env.ACPAGENTER_MEMORY_MCP ?? process.env.NINEROUTER_MEMORY_MCP ?? "").trim().toLowerCase()
  );
}

function proxyBase() {
  const port = Number(process.env.PORT) || 20128;
  return `http://127.0.0.1:${port}`;
}

/**
 * @param {string} [projectRoot]  session cwd — becomes the tools' default project
 * @returns {object|null}  ACP mcpServers entry, or null when disabled
 */
export function memoryMcpTarget({ projectRoot = null } = {}) {
  if (envDisabled()) return null;
  const url = new URL(`${proxyBase()}/api/mcp-proxy/${MEMORY_MCP_PROXY_ID}`);
  if (projectRoot) url.searchParams.set("project", projectRoot);
  return {
    type: "http",
    name: MEMORY_MCP_SERVER_NAME,
    url: url.toString(),
    headers: [{ name: MCP_PROXY_KEY_HEADER, value: getMcpProxyKey() }],
  };
}
