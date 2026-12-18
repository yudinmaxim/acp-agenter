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

import { searchMemory, addMemory, digestMemory, correctMemory } from "../db/repos/projectMemoryRepo.js";
import { recordMemoryEvent } from "./metrics.js";
import {
  PROJECT_MEMORY_KINDS,
  DECISION_STATUSES,
  buildDecisionContent,
} from "../../shared/constants/memory.js";

export const MEMORY_MCP_SERVER_NAME = "acp-agenter-memory";
export const MEMORY_MCP_PROTOCOL_VERSION = "2025-06-18";

const MAX_RESULT_CHARS = 8000;
const SEARCH_DEFAULT_LIMIT = 8;
const REMEMBER_KINDS = new Set(PROJECT_MEMORY_KINDS);
const DECISION_STATUS_SET = new Set(DECISION_STATUSES);
const MAX_OPTIONS = 20;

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
      "Store a durable project fact, decision, structure map or note in shared memory so future sessions can find it. " +
      "Use kind='decision' for choices/forks (with options, chosen, rationale, consequences), kind='structure' for a map of modules/directories. " +
      "Use for knowledge that outlives this conversation — do NOT store secrets, credentials or transient task state.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short label (max ~120 chars). For a decision, the statement being decided." },
        content: { type: "string", description: "The fact/decision/note itself. For kind=decision it may be omitted when the structured fields below are given." },
        kind: {
          type: "string",
          enum: [...REMEMBER_KINDS],
          description:
            "Default 'note'. Use 'decision' for choices/forks, 'structure' for a map of modules and directories, 'gotcha' for pitfalls.",
        },
        project: { type: "string", description: "Project root path. Optional — defaults to this session's project." },
        // Structured decision fields — stored in projectMemory.meta so a future
        // UI can filter by chosen option or status without parsing Markdown.
        context: { type: "string", description: "kind=decision: why the choice came up." },
        options: {
          type: "array",
          items: { type: "string" },
          description: "kind=decision: options/forks that were considered.",
        },
        chosen: { type: "string", description: "kind=decision: the option that was chosen." },
        rationale: { type: "string", description: "kind=decision: why this option won." },
        consequences: { type: "string", description: "kind=decision: what this choice costs or rules out." },
        decisionStatus: {
          type: "string",
          enum: [...DECISION_STATUSES],
          description: "kind=decision: lifecycle status (default 'accepted').",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "memory_correct",
    description:
      "Correct an existing memory card in place instead of storing a near-duplicate: pass the id from memory_search and the fields to change. " +
      "append=true adds to the content instead of replacing it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Memory id (from memory_search results)." },
        title: { type: "string", description: "New short label." },
        content: { type: "string", description: "New body (or the text to append)." },
        kind: { type: "string", enum: [...REMEMBER_KINDS], description: "Re-classify the card." },
        status: { type: "string", description: "Lifecycle status, e.g. active or archived." },
        append: { type: "boolean", description: "Append content to the existing card instead of replacing it." },
      },
      required: ["id"],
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

function textField(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

const TOOL_EVENTS = {
  memory_search: "mcpSearch",
  memory_remember: "mcpRemember",
  memory_digest: "mcpDigest",
  memory_correct: "mcpCorrect",
};

async function callTool(name, args = {}, projectFallback) {
  const event = TOOL_EVENTS[name];
  if (event) recordMemoryEvent(event);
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
      const rawContent = typeof args.content === "string" ? args.content.trim() : "";
      const kind = REMEMBER_KINDS.has(args.kind) ? args.kind : "note";
      const structured = {
        context: textField(args.context),
        chosen: textField(args.chosen),
        rationale: textField(args.rationale),
        consequences: textField(args.consequences),
      };
      const options = Array.isArray(args.options)
        ? args.options
            .filter((value) => typeof value === "string" && value.trim())
            .map((value) => value.trim())
            .slice(0, MAX_OPTIONS)
        : [];
      const content = kind === "decision"
        ? buildDecisionContent({ content: rawContent, ...structured })
        : rawContent;
      if (!title || !content) {
        return textResult(
          "memory_remember requires 'title' and non-empty 'content' (kind=decision may use chosen/rationale instead)",
          true,
        );
      }
      const project = resolveProject(args, projectFallback);
      if (!project) return textResult("project is required (pass 'project' or use a session-bound memory endpoint)", true);
      const meta = kind === "decision"
        ? {
            ...(options.length ? { options } : {}),
            ...Object.fromEntries(Object.entries(structured).filter(([, value]) => value)),
            decisionStatus: DECISION_STATUS_SET.has(args.decisionStatus) ? args.decisionStatus : "accepted",
          }
        : null;
      const { id } = await addMemory({
        projectRoot: project,
        scope: "project",
        kind,
        title: title.slice(0, 200),
        content,
        meta,
        source: "agent",
      });
      return jsonResult({ ok: true, id, kind, project, ...(meta ? { meta } : {}) });
    }

    if (name === "memory_correct") {
      const id = Number(args.id);
      if (!Number.isInteger(id) || id <= 0) return textResult("memory_correct requires a numeric 'id'", true);
      const row = await correctMemory({
        id,
        title: args.title,
        content: args.content,
        kind: args.kind,
        status: args.status,
        mode: args.append ? "append" : "replace",
      });
      return jsonResult({ ok: true, id: row.id, revision: row.revision, kind: row.kind, status: row.status, title: row.title });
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
