// Project memory pilot (SPEC §13 phase B): repo + FTS + harvest + digest
// injection. Temp DATA_DIR, fictional data only.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-pmem-"));

let repo, createAcpServer, buildServer, makeOpenChild, makeChild, req, extractPrefix, CWD;

beforeAll(async () => {
  repo = await import("../../src/lib/db/repos/projectMemoryRepo.js");
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeOpenChild, makeChild, req, extractPrefix, CWD } = await import("../research/harness.mjs"));
});

const ROOT = "/tmp/fake-project";

describe("projectMemoryRepo", () => {
  it("add + token-OR search finds content (trigram = substring match)", async () => {
    await repo.addMemory({ projectRoot: ROOT, kind: "command", title: "dev server", content: "dev запуск: PORT=20128 npm run dev" });
    await repo.addMemory({ projectRoot: ROOT, kind: "gotcha", title: "sqlite", content: "better-sqlite3 падает на Node 24, используем node:sqlite" });
    // "npm 20128" is NOT a contiguous phrase in the content — whole-phrase
    // MATCH would miss; token-OR recovers it (research S5 finding).
    const r = await repo.searchMemory({ projectRoot: ROOT, q: "npm 20128" });
    expect(r.length).toBeGreaterThan(0);
    expect(r[0].title).toBe("dev server");
    // cyrillic substring works like the FTS prototype showed
    const r2 = await repo.searchMemory({ projectRoot: ROOT, q: "sqlite3" });
    expect(r2.some((m) => m.title === "sqlite")).toBe(true);
  });

  it("isolates projects", async () => {
    await repo.addMemory({ projectRoot: "/tmp/other-project", content: "совершенно другой проект про котов" });
    const r = await repo.searchMemory({ projectRoot: ROOT, q: "котов" });
    expect(r.length).toBe(0);
  });

  it("redacts secrets on write", async () => {
    const secret = "sk-TESTSECRET999999999";
    await repo.addMemory({ projectRoot: ROOT, content: `token is ${secret} ok` });
    const list = await repo.listMemory({ projectRoot: ROOT, kind: "note" });
    const row = list.find((m) => m.content.includes("token is"));
    expect(row.content).not.toContain(secret);
    expect(row.content).toContain("[redacted:token]");
  });

  it("structured decision meta round-trips and stays redacted", async () => {
    const root = "/tmp/taxonomy-project";
    const secret = "sk-METASECRET123456";
    await repo.addMemory({
      projectRoot: root,
      kind: "decision",
      title: "Storage engine",
      content: "Use SQLite",
      meta: { options: ["SQLite", "JSON"], chosen: "SQLite", rationale: `token ${secret}`, decisionStatus: "accepted" },
    });
    const [row] = await repo.listMemory({ projectRoot: root, kind: "decision" });
    expect(row.meta.chosen).toBe("SQLite");
    expect(row.meta.options).toEqual(["SQLite", "JSON"]);
    expect(row.meta.rationale).not.toContain(secret);
    expect(row.meta.rationale).toContain("[redacted:token]");
  });

  it("digest puts the structure map before facts and shows the chosen option", async () => {
    const root = "/tmp/taxonomy-digest";
    await repo.addMemory({ projectRoot: root, kind: "structure", title: "layout", content: "- src/lib/memory — MCP + repo" });
    await repo.addMemory({
      projectRoot: root,
      kind: "decision",
      title: "Memory store",
      content: "Keep memory in the central DB",
      meta: { chosen: "central SQLite", decisionStatus: "accepted" },
    });
    const digest = await repo.digestMemory({ projectRoot: root });
    expect(digest).toContain("Project structure:");
    expect(digest.indexOf("Project structure:")).toBeLessThan(digest.indexOf("Project memory:"));
    expect(digest).toContain("chosen: central SQLite");
    expect(digest).toContain("src/lib/memory");
  });

  it("sourceRef upsert is idempotent", async () => {
    const ref = "sess-x:3";
    await repo.addTurnMemory({ zedSessionId: "sess-x", projectRoot: ROOT, provider: "prov-a", userText: "первая версия", assistantText: "ответ", historyIndex: 3 });
    await repo.addTurnMemory({ zedSessionId: "sess-x", projectRoot: ROOT, provider: "prov-a", userText: "первая версия", assistantText: "ответ", historyIndex: 3 });
    const rows = (await repo.listMemory({ projectRoot: ROOT, scope: "thread" })).filter((m) => m.sourceRef === ref);
    expect(rows).toHaveLength(1);
    // and a changed payload under the same ref updates, not duplicates
    await repo.addTurnMemory({ zedSessionId: "sess-x", projectRoot: ROOT, provider: "prov-a", userText: "первая версия", assistantText: "другой ответ", historyIndex: 3 });
    const rows2 = (await repo.listMemory({ projectRoot: ROOT, scope: "thread" })).filter((m) => m.sourceRef === ref);
    expect(rows2).toHaveLength(1);
    expect(rows2[0].content).toContain("другой ответ");
  });

  it("short queries (<3 chars) fall back to LIKE", async () => {
    await repo.addMemory({ projectRoot: ROOT, content: "настрой порт 80 и 443" });
    const r = await repo.searchMemory({ projectRoot: ROOT, q: "80" });
    expect(r.length).toBeGreaterThan(0);
  });

  it("listMemoryProjects returns distinct roots and search honors status", async () => {
    const root = "/tmp/projects-list";
    await repo.addMemory({ projectRoot: root, content: "уникальный маркер статус-теста" });
    const { id } = await repo.addMemory({ projectRoot: root, content: "вторая запись статус-теста" });
    await repo.updateMemoryStatus(id, "archived");

    const projects = await repo.listMemoryProjects();
    expect(projects).toContain(root);
    expect(new Set(projects).size).toBe(projects.length);

    const active = await repo.searchMemory({ projectRoot: root, q: "статус-теста", status: "active" });
    expect(active.every((m) => m.status === "active")).toBe(true);
    const all = await repo.searchMemory({ projectRoot: root, q: "статус-теста" });
    expect(all.length).toBeGreaterThan(active.length);
  });

  it("digest composes project facts + recent turns within budget", async () => {
    const d = await repo.digestMemory({ projectRoot: ROOT, maxChars: 500 });
    expect(d.length).toBeLessThanOrEqual(500);
    expect(d).toContain("dev server");
  });
});

describe("ACP harvest + digest injection", () => {
  const MODELS = () => [
    { modelId: "prov-a/model-a", name: "A" },
    { modelId: "prov-b/model-b", name: "B" },
  ];

  it("completed turns land in projectMemory; next session gets digest", async () => {
    // Session 1: two turns on prov-a
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid1 = out.at(-1).result.sessionId;
    await server.handle(req(3, "session/prompt", { sessionId: sid1, prompt: [{ type: "text", text: "уникальный-маркер-alpha" }] }));
    await server.handle(req(4, "session/prompt", { sessionId: sid1, prompt: [{ type: "text", text: "второй ход beta" }] }));

    // Turn memories harvested?
    const turns = await repo.listMemory({ projectRoot: CWD, scope: "thread", kind: "turn" });
    const ours = turns.filter((m) => m.zedSessionId === sid1);
    expect(ours.length).toBe(2);
    expect(ours.some((m) => m.content.includes("уникальный-маркер-alpha"))).toBe(true);

    // Session 2 (same cwd): first prompt must carry the digest block.
    const { server: s2, out: o2, registry: reg2 } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await s2.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await s2.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid2 = o2.at(-1).result.sessionId;
    await s2.handle(req(3, "session/prompt", { sessionId: sid2, prompt: [{ type: "text", text: "продолжай" }] }));
    const firstPrompt = reg2.get("prov-a").prompts[0];
    const allText = firstPrompt.map((b) => b.text || "").join("\n");
    expect(allText).toContain("[Project memory");
    expect(allText).toContain("уникальный-маркер-alpha");

    // Third prompt in session 2: digest must NOT repeat.
    await s2.handle(req(4, "session/prompt", { sessionId: sid2, prompt: [{ type: "text", text: "ещё" }] }));
    const secondPromptText = reg2.get("prov-a").prompts[1].map((b) => b.text || "").join("\n");
    expect(secondPromptText).not.toContain("[Project memory");
  });

  it("cancelled turns are not harvested", async () => {
    const custom = makeChild({ provider: "prov-a", autoReply: "partial" });
    let listener = null;
    custom.onMessage = (fn) => { listener = fn; return () => {}; };
    let nid = 1;
    custom.sendRpc = (method, params) => {
      const id = nid++;
      if (method === "session/prompt") {
        setTimeout(() => listener?.({ id, result: { stopReason: "cancelled" } }), 1);
      } else setTimeout(() => listener?.({ id, result: {} }), 1);
      return id;
    };
    custom.sessionMode = { values: { development: "dev" } };
    const cwd = "/tmp/cancel-project";
    const { server, out } = await buildServer(createAcpServer, {
      openChild: async () => custom,
      modelCatalog: MODELS,
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;
    await server.handle(req(3, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "отменённый ход" }] }));
    const turns = await repo.listMemory({ projectRoot: cwd, scope: "thread", kind: "turn" });
    expect(turns.filter((m) => m.zedSessionId === sid)).toHaveLength(0);
  });
});
