// acp-agenter-memory — built-in MCP server exposing projectMemory to ACP agents.
//
// Transport: streamable HTTP, JSON responses only (no SSE). The endpoint is
// reached through /api/mcp-proxy/memory, which already enforces the shared
// proxy key; this module is transport- and framework-free so it can be unit
// tested without Next.js.
//
// Stateless by design: no mcp-session-id tracking. Every tools/call resolves
// the project root from (in order) the tool argument, then the `project`
// query param baked into the mcpServers URL at session/new time — which is
// the Zed session cwd and therefore the right default.

import { searchMemory, addMemory, digestMemory } from "../db/repos/projectMemoryRepo.js";

export const MEMORY_MCP_SERVER_NAME = "acp-agenter-memory";
export const MEMORY_MCP_PROTOCOL_VERSION = "2025-06-18";

const MAX_RESULT_CHARS = 8000;
const SEARCH_DEFAULT_LIMIT = 8;
const REMEMBER_KINDS = new Set(["note", "fact", "decision", "gotcha", "todo"]);

function textResult(text, isError = false) {
  return {
    content: [{ type: "text", text: String(text).slice(0, MAX_RESULT_CHARS) }],
    isError,
  };
}

function jsonResult(obj) {
  return textResult(JSON.stringify(obj, null, 2));
}

const TOOLS = [
  {
    name: "memory_search",
    description:
      "Search the project's persistent memory (facts, decisions and earlier session turns) for information relevant to the current task.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for — keywords or a short question." },
        project: { type: "string", description: "Project root path. Optional — defaults to this session's project." },
        limit: { type: "number", description: "Max results (default 8, max 50)." },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_remember",
    description:
      "Store a durable project fact, decision or note in shared memory so future sessions can find it. Use for knowledge that outlives this conversation — do NOT store secrets, credentials or transient task state.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short label (max ~120 chars)." },
        content: { type: "string", description: "The fact/decision/note itself." },
        kind: { type: "string", enum: [...REMEMBER_KINDS], description: "Default 'note'." },
        project: { type: "string", description: "Project root path. Optional — defaults to this session's project." },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "memory_digest",
    description:
      "Return the compact project-memory digest: curated project facts plus the most recent work turns from earlier sessions in this project.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project root path. Optional — defaults to this session's project." },
      },
    },
  },
];

function resolveProject(args, fallback) {
  const p = args && typeof args.project === "string" && args.project.trim() ? args.project.trim() : fallback;
  return p || null;
}

async function callTool(name, args = {}, projectFallback) {
  try {
    if (name === "memory_search") {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      if (!q) return textResult("memory_search requires a non-empty 'query'", true);
      const project = resolveProject(args, projectFallback);
      if (!project) return textResult("project is required (pass 'project' or use a session-bound memory endpoint)", true);
      const rows = await searchMemory({
        projectRoot: project,
        q,
        limit: args.limit ?? SEARCH_DEFAULT_LIMIT,
      });
      if (!rows.length) return textResult(`No memory entries found for query: ${q}`);
      const body = rows
        .map((m, i) => `#${i + 1} [${m.kind}] ${m.title || "(untitled)"}\n${(m.content || "").slice(0, 600)}`)
        .join("\n\n---\n\n");
      return textResult(body);
    }

    if (name === "memory_remember") {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!title || !content) return textResult("memory_remember requires 'title' and 'content'", true);
      const project = resolveProject(args, projectFallback);
      if (!project) return textResult("project is required (pass 'project' or use a session-bound memory endpoint)", true);
      const kind = REMEMBER_KINDS.has(args.kind) ? args.kind : "note";
      const { id } = await addMemory({
        projectRoot: project,
        scope: "project",
        kind,
        title: title.slice(0, 200),
        content,
        source: "agent",
      });
      return jsonResult({ ok: true, id, kind, project });
    }

    if (name === "memory_digest") {
      const project = resolveProject(args, projectFallback);
      if (!project) return textResult("project is required (pass 'project' or use a session-bound memory endpoint)", true);
      const digest = await digestMemory({ projectRoot: project });
      return textResult(digest || "(project memory is empty)");
    }

    return textResult(`unknown tool: ${name}`, true);
  } catch (err) {
    // Fail-open per tool: an error is a tool result, never a transport failure.
    return textResult(`memory tool failed: ${err?.message || err}`, true);
  }
}

/**
 * Handle one JSON-RPC message. Returns the response object, an array for
 * batched input, or null when the payload contains only notifications.
 * `projectFallback` is the project root baked into the endpoint URL.
 */
export async function handleMemoryMcpPayload(payload, { projectFallback = null } = {}) {
  const handleOne = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    switch (method) {
      case "initialize":
        if (!isRequest) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MEMORY_MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: MEMORY_MCP_SERVER_NAME, version: "1.0" },
          },
        };
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return isRequest ? { jsonrpc: "2.0", id, result: {} } : null;
      case "tools/list":
        return isRequest
          ? { jsonrpc: "2.0", id, result: { tools: TOOLS } }
          : null;
      case "tools/call": {
        if (!isRequest) return null;
        const name = params?.name;
        const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const result = await callTool(name, args, projectFallback);
        return { jsonrpc: "2.0", id, result };
      }
      default:
        if (!isRequest) return null;
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        };
    }
  };

  if (Array.isArray(payload)) {
    const out = [];
    for (const msg of payload) {
      const r = await handleOne(msg);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleOne(payload);
}
