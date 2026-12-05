// HTTP glue for the built-in memory MCP endpoint (/api/mcp-proxy/memory).
// Kept separate from mcpServer.js so the JSON-RPC core stays transport-free.

import { handleMemoryMcpPayload } from "./mcpServer.js";

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * Serve one MCP-over-HTTP request. `projectFallback` comes from the `project`
 * query param that memoryMcpTarget() bakes into the agent-facing URL.
 */
export async function handleMemoryMcpHttp(request) {
  if (request.method !== "POST") {
    // Streamable HTTP allows GET for server-initiated streams; this server
    // never initiates, so refuse politely rather than hang the agent.
    return json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "GET not supported" } }, 405);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  }

  const projectFallback = new URL(request.url).searchParams.get("project") || null;
  try {
    const result = await handleMemoryMcpPayload(payload, { projectFallback });
    if (result === null) return new Response(null, { status: 202 });
    return json(result);
  } catch (err) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(err?.message || err) } }, 500);
  }
}
