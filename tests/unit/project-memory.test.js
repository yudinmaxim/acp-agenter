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

  it("hybrid search puts a semantic hit in front of lexical ones", async () => {
    const root = "/tmp/vector-project";
    const { getAdapter } = await import("../../src/lib/db/driver.js");
    const { floatsToBlob } = await import("../../src/lib/memory/embeddingMath.js");
    const semantic = await repo.addMemory({ projectRoot: root, title: "deploy pipeline", content: "kubernetes rollout with canary" });
    const lexical = await repo.addMemory({ projectRoot: root, title: "css theming", content: "tailwind tokens for the dashboard" });
    const db = await getAdapter();
    db.run("UPDATE projectMemory SET embedding = ?, embeddingModel = 'test/model' WHERE id = ?", [floatsToBlob([1, 0]), semantic.id]);
    db.run("UPDATE projectMemory SET embedding = ?, embeddingModel = 'test/model' WHERE id = ?", [floatsToBlob([0, 1]), lexical.id]);
    // The query vector points at the deploy row; "css" only matches the other
    // lexically. Both must survive, the semantic one first.
    const r = await repo.searchMemory({ projectRoot: root, q: "css", queryEmbedding: [1, 0], limit: 10 });
    expect(r[0].id).toBe(semantic.id);
    expect(r[0].match).toBe("vector");
    expect(r.find((m) => m.id === lexical.id)?.match).toBe("lexical");
    // The deadline fallback path: semantic off ignores the vector and returns
    // exactly the lexical answer.
    const lexicalOnly = await repo.searchMemory({ projectRoot: root, q: "css", queryEmbedding: [1, 0], semantic: false, limit: 10 });
    expect(lexicalOnly.map((m) => m.id)).toEqual([lexical.id]);
  });

  it("corrects a card in place instead of duplicating it", async () => {
    const root = "/tmp/correct-project";
    const { id } = await repo.addMemory({ projectRoot: root, kind: "note", title: "old title", content: "alpha old body" });
    const original = await repo.getMemory(id);
    expect(original.meta?.contentHash).toBeTruthy();
    const corrected = await repo.correctMemory({ id, title: "new title", content: "beta new body" });
    expect(corrected.id).toBe(id);
    expect(corrected.revision).toBe(1);
    expect(corrected.title).toBe("new title");
    // Provenance: a new hash that points at the version it replaced.
    expect(corrected.meta.supersedes).toBe(original.meta.contentHash);
    expect(corrected.meta.contentHash).not.toBe(original.meta.contentHash);
    expect(corrected.meta.provenance?.updatedAt).toBeTruthy();
    expect((await repo.getMemory(id)).content).toBe("beta new body");
    // The FTS row follows the correction: new text found, old text gone.
    expect((await repo.searchMemory({ projectRoot: root, q: "beta" })).map((m) => m.id)).toContain(id);
    expect((await repo.searchMemory({ projectRoot: root, q: "alpha" })).map((m) => m.id)).not.toContain(id);
  });

  it("appends to a card and rejects empty or unknown corrections", async () => {
    const { id } = await repo.addMemory({ projectRoot: "/tmp/correct-project", content: "first part" });
    const appended = await repo.correctMemory({ id, content: "second part", mode: "append" });
    expect(appended.content).toBe("first part\n\nsecond part");
    await expect(repo.correctMemory({ id })).rejects.toThrow(/at least one/);
    await expect(repo.correctMemory({ id: 999999, content: "x" })).rejects.toThrow(/not found/);
  });

  it("redacts secrets in a correction", async () => {
    const { id } = await repo.addMemory({ projectRoot: "/tmp/correct-project", content: "safe" });
    const corrected = await repo.correctMemory({ id, content: "token sk-TESTSECRET999999999 here" });
    expect(corrected.content).not.toContain("sk-TESTSECRET999999999");
    expect(corrected.content).toContain("[redacted:token]");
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

describe("turn quality filter and cleanup", () => {
  it("classifies filler/continuation prompts as low value", async () => {
    const { isLowValuePrompt } = await import("../../src/lib/memory/turnFilter.js");
    for (const text of [
      "давай", "продолжай", "кидай коммит", "давай, продолжай!", "ок", "спасибо",
      "continue", "let's go", "% давай", "длай коммит", "ltkfq rjvvbn", "hi", "test",
    ]) {
      expect(isLowValuePrompt(text), text).toBe(true);
    }
    for (const text of [
      "давай что у нас в планах дальше?", "добавь Reasoning Level",
      "запусти тесты и покажи ошибки", "fix the memory cleanup bug",
      "d j,otv cltkfq dc`? xnj vj;yj b ajhvbheq yjdsq cgbcjr",
    ]) {
      expect(isLowValuePrompt(text), text).toBe(false);
    }
  });

  it("does not harvest filler prompts as turns", async () => {
    const root = "/tmp/turn-filter-harvest";
    const skipped = await repo.addTurnMemory({
      zedSessionId: "s-filter", projectRoot: root, provider: "prov-a",
      userText: "продолжай", assistantText: "сделал много полезного", historyIndex: 1,
    });
    expect(skipped).toBeNull();
    const kept = await repo.addTurnMemory({
      zedSessionId: "s-filter", projectRoot: root, provider: "prov-a",
      userText: "добавь фильтр мусорных ходов в память", assistantText: "готово", historyIndex: 2,
    });
    expect(kept).not.toBeNull();
    const rows = await repo.listMemory({ projectRoot: root, scope: "thread", kind: "turn" });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toContain("фильтр");
  });

  it("cleanupJunkTurns removes legacy junk turns and keeps meaningful ones", async () => {
    const root = "/tmp/turn-filter-cleanup";
    const { isLowValuePrompt } = await import("../../src/lib/memory/turnFilter.js");
    expect(isLowValuePrompt("кидай коммит")).toBe(true);
    await repo.addMemory({
      projectRoot: root, scope: "thread", kind: "turn", title: "продолжай",
      content: "User: продолжай\nAssistant: ок", sourceRef: "legacy-s:1",
    });
    await repo.addMemory({
      projectRoot: root, scope: "thread", kind: "turn", title: "кидай коммит",
      content: "User: кидай коммит\nAssistant: закоммитил", sourceRef: "legacy-s:2",
    });
    await repo.addMemory({
      projectRoot: root, scope: "thread", kind: "turn", title: "починил парсер памяти",
      content: "User: починил парсер памяти\nAssistant: готово", sourceRef: "legacy-s:3",
    });
    await repo.addMemory({
      projectRoot: root, scope: "project", kind: "fact", title: "порт приложения",
      content: "Порт приложения — 20130",
    });

    const dry = await repo.cleanupJunkTurns({ projectRoot: root, dryRun: true });
    expect(dry.matched).toBe(2);
    expect(dry.removed).toBe(0);

    const res = await repo.cleanupJunkTurns({ projectRoot: root });
    expect(res.removed).toBe(2);
    const remaining = await repo.listMemory({ projectRoot: root, status: null });
    expect(remaining).toHaveLength(2);
    expect(remaining.some((m) => m.title === "починил парсер памяти")).toBe(true);
    expect(remaining.some((m) => m.kind === "fact")).toBe(true);
  });

  it("digest skips legacy junk turns even before cleanup", async () => {
    const root = "/tmp/turn-filter-digest";
    await repo.addMemory({
      projectRoot: root, scope: "thread", kind: "turn", title: "продолжай",
      content: "User: продолжай\nAssistant: болтовня", sourceRef: "legacy-d:1",
    });
    await repo.addMemory({
      projectRoot: root, scope: "thread", kind: "turn", title: "починил сборку проекта",
      content: "User: починил сборку проекта\nAssistant: тесты зеленые", sourceRef: "legacy-d:2",
    });
    const digest = await repo.digestMemory({ projectRoot: root });
    expect(digest).toContain("починил сборку проекта");
    expect(digest).not.toContain("продолжай");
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

    // Filler prompts ("продолжай", "ещё") must not be harvested as turns.
    const turnsAfter = await repo.listMemory({ projectRoot: CWD, scope: "thread", kind: "turn" });
    expect(turnsAfter.filter((m) => m.zedSessionId === sid2)).toHaveLength(0);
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
