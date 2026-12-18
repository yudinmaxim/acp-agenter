// Built-in project-memory MCP server (phase C1): JSON-RPC handler, HTTP glue,
// mcpServers target injection into ACP sessions. Temp DATA_DIR, fictional data.

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-mcp-mem-"));
process.env.PORT = "29999";
// session/new also resolves registry MCPs + the env-gated host-runner plugin;
// keep both out of the assertions (real env may enable them).
process.env.ACPAGENTER_HOST_RUNNER = "0";
process.env.NINEROUTER_HOST_RUNNER = "0";
// Same isolation for sqlang: a host-installed binary must not leak into
// the mcpServers assertions below.
process.env.ACPAGENTER_SQLANG_BIN = "/nonexistent/sqlang";
// And godot-mcp: the image ships it on PATH, which would add a third server.
process.env.ACPAGENTER_GODOT_MCP_BIN = "/nonexistent/godot-mcp";

let mcp, http, target, proxyKey, repo, createAcpServer, harness;

beforeAll(async () => {
  mcp = await import("../../src/lib/memory/mcpServer.js");
  http = await import("../../src/lib/memory/mcpHttp.js");
  target = await import("../../src/lib/mcp/memoryTarget.js");
  proxyKey = await import("../../src/lib/mcp/proxyKey.js");
  repo = await import("../../src/lib/db/repos/projectMemoryRepo.js");
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  harness = await import("../research/harness.mjs");
});

afterEach(() => {
  delete process.env.ACPAGENTER_MEMORY_MCP;
});

const PROJ = "/tmp/mem-mcp-project";
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });

describe("memory MCP JSON-RPC core", () => {
  it("initialize advertises tools capability", async () => {
    const res = await mcp.handleMemoryMcpPayload(rpc(1, "initialize", { protocolVersion: "2025-06-18" }));
    expect(res.result.serverInfo.name).toBe("acp-agenter-memory");
    expect(res.result.capabilities.tools).toEqual({});
  });

  it("notifications produce no response", async () => {
    const res = await mcp.handleMemoryMcpPayload({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res).toBeNull();
  });

  it("tools/list exposes search/remember/correct/digest", async () => {
    const res = await mcp.handleMemoryMcpPayload(rpc(2, "tools/list"));
    const names = res.result.tools.map((t) => t.name);
    expect(names).toEqual(["memory_search", "memory_remember", "memory_correct", "memory_digest"]);
    expect(res.result.tools[0].inputSchema.required).toContain("query");
    const remember = res.result.tools.find((t) => t.name === "memory_remember");
    expect(remember.inputSchema.properties.kind.enum).toContain("structure");
    expect(remember.inputSchema.properties.kind.enum).toContain("decision");
    expect(remember.inputSchema.properties.decisionStatus.enum).toContain("accepted");
  });

  it("kind=decision stores structured meta without requiring content", async () => {
    const res = await mcp.handleMemoryMcpPayload(rpc(13, "tools/call", {
      name: "memory_remember",
      arguments: {
        title: "Storage engine",
        kind: "decision",
        options: ["SQLite", "JSON files"],
        chosen: "SQLite",
        rationale: "FTS + transactions",
        decisionStatus: "accepted",
      },
    }), { projectFallback: PROJ });
    expect(res.result.isError).toBe(false);
    const payload = JSON.parse(res.result.content[0].text);
    expect(payload.kind).toBe("decision");

    const rows = await repo.listMemory({ projectRoot: PROJ, kind: "decision" });
    const row = rows.find((m) => m.title === "Storage engine");
    expect(row.meta.chosen).toBe("SQLite");
    expect(row.meta.options).toEqual(["SQLite", "JSON files"]);
    expect(row.meta.decisionStatus).toBe("accepted");
    expect(row.content).toContain("Chosen: SQLite");
    expect(row.content).toContain("Why: FTS + transactions");
  });

  it("memory_correct edits a card in place", async () => {
    const created = await mcp.handleMemoryMcpPayload(rpc(21, "tools/call", {
      name: "memory_remember",
      arguments: { title: "dup", content: "first version" },
    }), { projectFallback: PROJ });
    const { id } = JSON.parse(created.result.content[0].text);
    const res = await mcp.handleMemoryMcpPayload(rpc(22, "tools/call", {
      name: "memory_correct",
      arguments: { id, content: "second version", append: true },
    }));
    expect(res.result.isError).toBe(false);
    const payload = JSON.parse(res.result.content[0].text);
    expect(payload).toMatchObject({ ok: true, id, revision: 1 });
    expect((await repo.getMemory(id)).content).toBe("first version\n\nsecond version");
  });

  it("remember → search roundtrip uses projectFallback", async () => {    await mcp.handleMemoryMcpPayload(rpc(3, "tools/call", {
      name: "memory_remember",
      arguments: { title: "deploy port", content: "staging deploys go to port 8443" },
    }), { projectFallback: PROJ });
    const res = await mcp.handleMemoryMcpPayload(rpc(4, "tools/call", {
      name: "memory_search",
      arguments: { query: "deploy port" },
    }), { projectFallback: PROJ });
    expect(res.result.isError).toBe(false);
    expect(res.result.content[0].text).toContain("deploy port");
    expect(res.result.content[0].text).toContain("8443");
  });

  it("explicit project arg overrides the session fallback", async () => {
    await mcp.handleMemoryMcpPayload(rpc(5, "tools/call", {
      name: "memory_remember",
      arguments: { title: "other proj", content: "marker-other-project-777", project: "/tmp/other-proj" },
    }));
    const inProj = await mcp.handleMemoryMcpPayload(rpc(6, "tools/call", {
      name: "memory_search", arguments: { query: "marker-other-project-777" },
    }), { projectFallback: PROJ });
    expect(inProj.result.content[0].text).toContain("No memory entries found");
    const inOther = await repo.searchMemory({ projectRoot: "/tmp/other-proj", q: "marker-other-project-777" });
    expect(inOther.length).toBe(1);
  });

  it("digest returns project facts and recent turns", async () => {
    const res = await mcp.handleMemoryMcpPayload(rpc(7, "tools/call", {
      name: "memory_digest", arguments: {},
    }), { projectFallback: PROJ });
    expect(res.result.content[0].text).toContain("deploy port");
  });

  it("tool errors come back as isError results, not transport failures", async () => {
    const res = await mcp.handleMemoryMcpPayload(rpc(8, "tools/call", {
      name: "memory_remember", arguments: { title: "", content: "" },
    }), { projectFallback: PROJ });
    expect(res.result.isError).toBe(true);
    const missing = await mcp.handleMemoryMcpPayload(rpc(9, "tools/call", {
      name: "memory_search", arguments: {},
    }));
    expect(missing.result.isError).toBe(true);
  });

  it("unknown method → JSON-RPC error; batch works", async () => {
    const bad = await mcp.handleMemoryMcpPayload(rpc(10, "bogus/method"));
    expect(bad.error.code).toBe(-32601);
    const batch = await mcp.handleMemoryMcpPayload([rpc(11, "ping"), rpc(12, "tools/list")]);
    expect(batch).toHaveLength(2);
  });
});

describe("memory MCP HTTP glue", () => {
  const post = (url, body, headers = {}) =>
    new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("serves JSON-RPC over POST with ?project= fallback", async () => {
    const res = await http.handleMemoryMcpHttp(
      post(`http://x/api/mcp-proxy/memory?project=${encodeURIComponent(PROJ)}`, rpc(20, "tools/call", {
        name: "memory_digest", arguments: {},
      }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.content[0].text).toContain("deploy port");
  });

  it("rejects non-POST and malformed JSON", async () => {
    const get = await http.handleMemoryMcpHttp(new Request("http://x/api/mcp-proxy/memory", { method: "GET" }));
    expect(get.status).toBe(405);
    const bad = await http.handleMemoryMcpHttp(new Request("http://x/api/mcp-proxy/memory", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{oops",
    }));
    expect(bad.status).toBe(400);
  });
});

describe("memoryMcpTarget", () => {
  it("builds an ACP http mcpServers entry bound to the project", () => {
    const t = target.memoryMcpTarget({ projectRoot: PROJ });
    expect(t.type).toBe("http");
    expect(t.name).toBe("acp-agenter-memory");
    expect(t.url).toContain("/api/mcp-proxy/memory");
    expect(t.url).toContain(encodeURIComponent(PROJ));
    expect(t.headers[0].name).toBe(proxyKey.MCP_PROXY_KEY_HEADER);
    expect(t.headers[0].value).toBe(proxyKey.getMcpProxyKey());
  });

  it("returns null when ACPAGENTER_MEMORY_MCP disables it", () => {
    process.env.ACPAGENTER_MEMORY_MCP = "0";
    expect(target.memoryMcpTarget({ projectRoot: PROJ })).toBeNull();
  });
});

describe("ACP session wiring", () => {
  const MODELS = () => [{ modelId: "prov-a/model-a", name: "A" }];

  it("session/new appends the memory MCP server and preserves client servers", async () => {
    const opens = [];
    const openChild = async (opts) => {
      opens.push(opts);
      return harness.makeChild({ provider: "prov-a" });
    };
    const { server, out } = await harness.buildServer(createAcpServer, { openChild, modelCatalog: MODELS });
    await server.handle(harness.req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(harness.req(2, "session/new", {
      cwd: PROJ,
      model: "prov-a/model-a",
      mcpServers: [{ type: "http", name: "zed-own", url: "http://zed.local/mcp" }],
    }));
    expect(out.at(-1).result.sessionId).toBeTruthy();
    const servers = opens[0].mcpServers;
    expect(servers.map((s) => s.name)).toEqual(["zed-own", "acp-agenter-memory"]);
    expect(servers[1].url).toContain(`/api/mcp-proxy/memory?project=${encodeURIComponent(PROJ)}`);
  });

  it("a client-supplied acp-agenter-memory entry is not duplicated", async () => {
    const opens = [];
    const openChild = async (opts) => {
      opens.push(opts);
      return harness.makeChild({ provider: "prov-a" });
    };
    const { server, out } = await harness.buildServer(createAcpServer, { openChild, modelCatalog: MODELS });
    await server.handle(harness.req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(harness.req(2, "session/new", {
      cwd: PROJ,
      model: "prov-a/model-a",
      mcpServers: [{ type: "http", name: "acp-agenter-memory", url: "http://custom/mcp" }],
    }));
    expect(out.at(-1).result.sessionId).toBeTruthy();
    expect(opens[0].mcpServers).toHaveLength(1);
    expect(opens[0].mcpServers[0].url).toBe("http://custom/mcp");
  });
});
