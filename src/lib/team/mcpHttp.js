// HTTP glue for the built-in team MCP endpoint (/api/mcp-proxy/team).
// Same shape as memory/mcpHttp.js: JSON-RPC in, JSON out, no SSE.

import { handleTeamMcpPayload } from "./mcpServer.js";

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * Serve one MCP-over-HTTP request. `team`/`agent` come from the query params
 * that teamMcpTarget() bakes into the agent-facing URL.
 */
export async function handleTeamMcpHttp(request) {
  if (request.method !== "POST") {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "GET not supported" } }, 405);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  }

  const params = new URL(request.url).searchParams;
  const teamId = params.get("team") || null;
  const agent = params.get("agent") || null;
  try {
    const result = await handleTeamMcpPayload(payload, { teamId, agent });
    if (result === null) return new Response(null, { status: 202 });
    return json(result);
  } catch (err) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(err?.message || err) } }, 500);
  }
}
