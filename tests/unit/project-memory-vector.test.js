import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-pmem-vector-"));

vi.mock("../../src/lib/memory/embeddings.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedMemoryText: vi.fn() };
});

let repo;
let getAdapter;
let updateSettings;
let embedMemoryText;
let cosineSimilarity;

async function drainBackgroundIndexing() {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("project memory vector search", () => {
  beforeAll(async () => {
    ({ embedMemoryText, cosineSimilarity } = await import("../../src/lib/memory/embeddings.js"));
    repo = await import("../../src/lib/db/repos/projectMemoryRepo.js");
    ({ getAdapter } = await import("../../src/lib/db/driver.js"));
    ({ updateSettings } = await import("../../src/lib/db/repos/settingsRepo.js"));
    await getAdapter();
    await updateSettings({ memory: { embeddingModel: "openai/text-embedding-3-small" } });
  });

  beforeEach(() => {
    embedMemoryText.mockReset();
  });

  it("cosine similarity handles identical, orthogonal, and invalid vectors", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 0], [1])).toBeNull();
    expect(cosineSimilarity([1, Number.NaN], [1, 0])).toBeNull();
  });

  it("hybrid search recalls a semantic paraphrase absent from lexical matches", async () => {
    const root = "/tmp/vector-paraphrase";
    embedMemoryText.mockImplementation(async (text) => ({
      model: "openai/text-embedding-3-small",
      vector: /electric vehicle|automobile battery/i.test(text) ? [1, 0] : [0, 1],
    }));
    const { id: relevantId } = await repo.addMemory({
      projectRoot: root, scope: "project", kind: "fact", title: "EV charging",
      content: "An electric vehicle can charge overnight at home.",
    });
    await repo.addMemory({
      projectRoot: root, scope: "project", kind: "note", title: "Garden",
      content: "Tomatoes need regular watering.",
    });
    await drainBackgroundIndexing();

    const results = await repo.searchMemory({ projectRoot: root, q: "automobile battery" });
    expect(results.map((row) => row.id)).toContain(relevantId);
    expect(results[0].searchSources).toContain("vector");
  });

  it("compares FTS and hybrid recall on the fixed 8-question pilot set", async () => {
    const root = "/tmp/vector-recall-8";
    const cases = [
      { title: "dev server", content: "Запуск dev-сервера: PORT=20128 npm run dev. Дашборд на /dashboard, API на /v1.", q: "как запустить dev сервер", terms: ["запустить dev сервер", "20128"] },
      { title: "sqlite driver order", content: "Драйвер БД: bun:sqlite → better-sqlite3 → node:sqlite → sql.js. На Node 24 better-sqlite3 пропускается.", q: "почему better-sqlite3 не работает", terms: ["better-sqlite3", "sqlite driver"] },
      { title: "history cap", content: "dialogue.history ограничена 200 записями; replay окно — 40 записей / 24000 символов.", q: "что будет если история длинная", terms: ["история длинная", "history ограничена"] },
      { title: "tests", content: "Тесты: cd tests && npm install && npx vitest run. Baseline-гейт: verify-no-regression.", q: "как прогнать тесты", terms: ["прогнать тесты", "vitest"] },
      { title: "acp awareness", content: "awareness — индекс в history, не revision. При splice индексы сдвигаются вручную.", q: "awareness это что", terms: ["awareness"] },
      { title: "acp permissions", content: "ACP-агент спрашивает разрешение на каждый tool call; политика по action×scope.", q: "как разрешить агенту команды", terms: ["разрешить агенту команды", "action×scope"] },
      { title: "providers", content: "40+ провайдеров через open-sse; переводчик пивотит через OpenAI-формат.", q: "как добавить провайдера", terms: ["добавить провайдера", "40+ провайдеров"] },
      { title: "no cheap consolidation", content: "Модель консолидации памяти — только лучшая доступная; экономия частотой, не качеством.", q: "какую модель для дайджеста", terms: ["модель для дайджеста", "модель консолидации"] },
    ];
    const vectorFor = (text) => {
      const lower = text.toLowerCase();
      const index = cases.findIndex((entry) => entry.terms.some((term) => lower.includes(term)));
      return Array.from({ length: cases.length }, (_, i) => (i === index ? 1 : 0));
    };

    await updateSettings({ memory: { embeddingModel: "" } });
    embedMemoryText.mockResolvedValue(null);
    const rows = [];
    for (const entry of cases) {
      rows.push(await repo.addMemory({ projectRoot: root, scope: "project", kind: "fact", title: entry.title, content: entry.content }));
    }
    await drainBackgroundIndexing();

    let lexicalHits = 0;
    for (let i = 0; i < cases.length; i += 1) {
      const results = await repo.searchMemory({ projectRoot: root, q: cases[i].q, limit: 3 });
      if (results.some((row) => row.id === rows[i].id)) lexicalHits += 1;
    }

    await updateSettings({ memory: { embeddingModel: "openai/text-embedding-3-small" } });
    embedMemoryText.mockImplementation(async (text) => ({
      model: "openai/text-embedding-3-small",
      vector: vectorFor(text),
    }));
    let afterId = 0;
    while (true) {
      const result = await repo.reindexMemoryEmbeddings({ afterId, projectRoot: root });
      if (result.done) break;
      afterId = result.afterId;
    }
    let hybridHits = 0;
    for (let i = 0; i < cases.length; i += 1) {
      const results = await repo.searchMemory({ projectRoot: root, q: cases[i].q, limit: 3 });
      if (!results.some((row) => row.id === rows[i].id)) console.log(`[C2 recall miss] ${cases[i].q} → ${results.map((row) => row.title).join(", ")}`);
      else hybridHits += 1;
    }

    console.log(`[C2 recall] fixed 8: FTS=${lexicalHits}/8, hybrid with deterministic vectors=${hybridHits}/8`);
    expect(lexicalHits).toBeGreaterThanOrEqual(5);
    expect(hybridHits).toBe(8);
  });

  it("keeps project and scope filters on vector candidates", async () => {
    const root = "/tmp/vector-scope-filter";
    embedMemoryText.mockResolvedValue({ model: "openai/text-embedding-3-small", vector: [1, 0] });
    const { id: projectId } = await repo.addMemory({
      projectRoot: root, scope: "project", kind: "fact", title: "shared semantic marker", content: "shared semantic marker",
    });
    await repo.addMemory({
      projectRoot: "/tmp/vector-other-project", scope: "thread", kind: "turn", title: "shared semantic marker", content: "shared semantic marker",
    });
    await drainBackgroundIndexing();

    const results = await repo.searchMemory({ projectRoot: root, q: "shared semantic marker", scope: "thread" });
    expect(results).toHaveLength(0);
    const projectResults = await repo.searchMemory({ projectRoot: root, q: "shared semantic marker" });
    expect(projectResults.map((row) => row.id)).toContain(projectId);
    expect(projectResults.every((row) => row.projectRoot === root)).toBe(true);
  });

  it("falls back to FTS when query embedding fails", async () => {
    const root = "/tmp/vector-fallback";
    embedMemoryText.mockResolvedValue({ model: "openai/text-embedding-3-small", vector: [1, 0] });
    await repo.addMemory({ projectRoot: root, title: "lexical marker", content: "the lexical fallback marker is stored" });
    await drainBackgroundIndexing();
    embedMemoryText.mockRejectedValue(new Error("provider offline"));

    const results = await repo.searchMemory({ projectRoot: root, q: "lexical fallback marker" });
    expect(results.some((row) => row.title === "lexical marker")).toBe(true);
    expect(results[0].searchSource).toBe("fts");
  });

  it("reindexes one missing vector per call and resumes with its cursor", async () => {
    const root = "/tmp/vector-reindex";
    embedMemoryText.mockResolvedValue(null);
    const entries = [];
    for (let i = 0; i < 3; i += 1) {
      entries.push(await repo.addMemory({ projectRoot: root, title: `reindex ${i}`, content: `row ${i}` }));
    }
    await drainBackgroundIndexing();
    embedMemoryText.mockResolvedValue({ model: "openai/text-embedding-3-small", vector: [0.5, 0.5] });

    const first = await repo.reindexMemoryEmbeddings({ projectRoot: root });
    const second = await repo.reindexMemoryEmbeddings({ afterId: first.afterId, projectRoot: root });
    const third = await repo.reindexMemoryEmbeddings({ afterId: second.afterId, projectRoot: root });
    const done = await repo.reindexMemoryEmbeddings({ afterId: third.afterId, projectRoot: root });
    expect([first.indexed, second.indexed, third.indexed]).toEqual([1, 1, 1]);
    expect(done.done).toBe(true);
    expect(entries.map((entry) => entry.id)).toEqual([first.afterId, second.afterId, third.afterId]);
  });
});
