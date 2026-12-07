// §13.0a scenarios 5–6 — memory usefulness prototype + secret-path audit.
// Scenario 5 is a small reproducible comparison (fictional project data).
// Scenario 6 empirically checks where a canary secret lands.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-mem-"));

let createAcpServer, buildServer, makeChild, req, extractPrefix, extractUserText, CWD;
let getAcpDialogueById, getAdapter;

const CANARY = "sk-FAKE-CANARY-9f8e7d6c5b";

beforeAll(async () => {
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeChild, req, extractPrefix, extractUserText, CWD } = await import("./harness.mjs"));
  ({ getAcpDialogueById } = await import("../../src/lib/db/repos/acpDialoguesRepo.js"));
  ({ getAdapter } = await import("../../src/lib/db/driver.js"));
});

const MODELS = () => [
  { modelId: "prov-a/model-a", name: "A" },
  { modelId: "prov-b/model-b", name: "B" },
];

// ─── Scenario 5: usefulness of card-search vs baseline ──────────────────
// Fictional project "gateway" with 8 memory cards. Questions a real agent
// asks; compare (a) rg over raw docs vs (b) trigram MATCH over cards.

const CARDS = [
  { id: 1, kind: "command", title: "dev server", content: "Запуск dev-сервера: PORT=20128 npm run dev. Дашборд на /dashboard, API на /v1." },
  { id: 2, kind: "gotcha", title: "sqlite driver order", content: "Драйвер БД: bun:sqlite → better-sqlite3 → node:sqlite → sql.js. На Node 24 лучше-sqlite3 пропускается (SIGSEGV)." },
  { id: 3, kind: "decision", title: "history cap", content: "dialogue.history ограничена 200 записями; replay окно — 40 записей / 24000 символов; записи режутся до 8000." },
  { id: 4, kind: "command", title: "tests", content: "Тесты: cd tests && npm install && npx vitest run. Baseline-гейт: tests/__baseline__/verify-no-regression.mjs." },
  { id: 5, kind: "fact", title: "acp awareness", content: "awareness — индекс в history, не revision. При splice индексы сдвигаются вручную." },
  { id: 6, kind: "gotcha", title: "acp permissions", content: "ACP-агент спрашивает разрешение на каждый tool call; политика по action×scope, header x-acp-agenter-acp-permissions." },
  { id: 7, kind: "fact", title: "providers", content: "40+ провайдеров через open-sse; переводчик пивотит через OpenAI-формат; direct routes для хрупких пар." },
  { id: 8, kind: "decision", title: "no cheap consolidation", content: "Модель консолидации памяти — только лучшая доступная; экономия частотой (debounce), не качеством." },
];

const QUESTIONS = [
  { q: "как запустить dev сервер", expect: [1] },
  { q: "почему better-sqlite3 не работает", expect: [2] },
  { q: "что будет если история длинная", expect: [3] },
  { q: "как прогнать тесты", expect: [4] },
  { q: "awareness это что", expect: [5] },
  { q: "как разрешить агенту команды", expect: [6] },
  { q: "как добавить провайдера", expect: [7] },
  { q: "какую модель для дайджеста", expect: [8] },
];

describe("S5 — usefulness: card search vs raw-doc baseline", () => {
  it("trigram MATCH over 8 cards answers the fixed question set", async () => {
    const db = await getAdapter();
    db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS memFts USING fts5(kind UNINDEXED, title, content, tokenize='trigram')`);
    for (const c of CARDS) {
      db.run("INSERT INTO memFts(kind,title,content) VALUES (?,?,?)", [c.kind, c.title, c.content]);
    }
    let hits = 0;
    const rows = [];
    for (const { q, expect: exp } of QUESTIONS) {
      // Strategy A: whole question as one quoted phrase (trigram substring).
      const phrase = `"${q.replace(/"/g, "")}"`;
      const rPhrase = db.all(
        "SELECT rowid, title, bm25(memFts) s FROM memFts WHERE memFts MATCH ? ORDER BY s LIMIT 3",
        [phrase],
      );
      // Strategy B: per-token OR — each ≥3-char token as its own phrase.
      const tokens = q.split(/\s+/).filter((t) => t.length >= 3).map((t) => `"${t}"`);
      const rOr = tokens.length
        ? db.all(
            `SELECT rowid, title, bm25(memFts) s FROM memFts WHERE memFts MATCH ? ORDER BY s LIMIT 3`,
            [tokens.join(" OR ")],
          )
        : [];
      const gotPhrase = rPhrase.map((x) => CARDS[x.rowid - 1]?.id);
      const gotOr = rOr.map((x) => CARDS[x.rowid - 1]?.id);
      const okPhrase = exp.some((e) => gotPhrase.includes(e));
      const okOr = exp.some((e) => gotOr.includes(e));
      if (okPhrase) hits++;
      rows.push({ q, phrase: gotPhrase, or: gotOr, okPhrase, okOr });
    }
    for (const r of rows) {
      console.log(`[research] Q="${r.q}" phrase→${JSON.stringify(r.phrase)} ${r.okPhrase ? "OK" : "MISS"} | ` +
        `tokens→${JSON.stringify(r.or)} ${r.okOr ? "OK" : "MISS"}`);
    }
    const orHits = rows.filter((r) => r.okOr).length;
    console.log(`[research] hit rate: phrase=${hits}/${QUESTIONS.length}, token-OR=${orHits}/${QUESTIONS.length}`);
    // Lexical search needs tokenization strategy; whole-phrase MATCH is
    // substring-only and misses paraphrases. Informational, not a gate.
    expect(hits + orHits).toBeGreaterThan(0);
  });

  it("handoff: raw history tail vs compiled digest (qualitative)", async () => {
    // Simulate: 6-turn dialogue, then measure what a fresh agent would see.
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;
    const turns = [
      "Настрой SQLite драйвер с fallback-цепочкой",
      "Добавь FTS5 trigram поиск по памяти",
      "Важно: не использовать дешёвую модель для консолидации",
      "Запусти тесты через npx vitest run",
      "Почини awareness rollback при ошибке child",
      "Закоммить изменения conventional-стилем",
    ];
    for (const t of turns) {
      await server.handle(req(out.length + 1, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: t }] }));
    }
    await server.handle(req(out.length + 1, "session/set_config_option", { sessionId: sid, configId: "model", value: "prov-b/model-b" }));
    await server.handle(req(out.length + 1, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "продолжай" }] }));
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    const d = server.dialogues.get(sid);
    console.log(`[research] handoff payload: history=${d.history.length} entries, ` +
      `prefix chars=${prefix.length}, prefix/token-estimate≈${Math.round(prefix.length / 4)}`);
    console.log(`[research] prefix contains ALL 6 user turns: ${turns.every((t) => prefix.includes(t))}`);
    console.log(`[research] sample prefix tail: ...${prefix.slice(-300)}`);
    // A compiled digest would compress 6 turns → ~10 lines; raw replay sends
    // everything verbatim. Both "work"; the difference is tokens + noise.
  });
});

// ─── Scenario 6: secret-path audit ───────────────────────────────────────

describe("S6 — secret paths", () => {
  it("canary in user text + assistant echo: persistence and cross-provider replay", async () => {
    const registry = new Map();
    const { server, out } = await buildServer(createAcpServer, {
      openChild: async ({ model }) => {
        const provider = String(model).split("/")[0];
        if (!registry.has(provider)) registry.set(provider, makeChild({ provider, autoReply: `ok ${CANARY}` }));
        return registry.get(provider);
      },
      modelCatalog: MODELS,
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;

    // Turn 1: user pastes a secret; assistant echoes it in the reply.
    await server.handle(req(3, "session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: `my key is ${CANARY}, configure it` }],
    }));
    // Turn 2: switch provider — the canary should appear in prov-b's prefix
    // if history replay carries it (expected: YES, raw text).
    await server.handle(req(4, "session/set_config_option", { sessionId: sid, configId: "model", value: "prov-b/model-b" }));
    await server.handle(req(5, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "continue" }] }));

    // Inspect persisted dialogue blob (repo returns parsed `data` fields
    // at top level: stored.history / stored.transcript / stored.childSessions)
    const stored = await getAcpDialogueById(sid);
    const storedStr = JSON.stringify(stored || {});
    console.log(`[research] canary in persisted row=${storedStr.includes(CANARY)}`);

    const d = server.dialogues.get(sid);
    const histTexts = (d.history || []).map((e) => e.text).join("\n");
    // Cross-provider replay: BEFORE the A4 fix the canary reached prov-b
    // verbatim; now render-time redaction strips sk-* shapes. Storage keeps
    // the raw text (faithful record), replay does not.
    const bChild = registry.get("prov-b");
    const bPrefix = extractPrefix(bChild.prompts[0]) || "";
    console.log(`[research] canary in prov-b prefix=${bPrefix.includes(CANARY)} (expected false post-A4), ` +
      `redacted-marker=${bPrefix.includes("[redacted")}, ` +
      `in history=${histTexts.includes(CANARY)}, history entries=${d.history.length}`);
    expect(histTexts).toContain(CANARY);
    expect(bPrefix).not.toContain(CANARY);
    expect(bPrefix).toContain("[redacted");
  });

  it("canary inside tool_call rawInput reaches transcript + other providers", async () => {
    let listener = null;
    const child = makeChild({ provider: "prov-a", autoReply: "done" });
    child.onMessage = (fn) => { listener = fn; return () => {}; };
    const origSend = child.sendRpc;
    child.sendRpc = (method, params) => {
      const id = origSend(method, params);
      if (method === "session/prompt") {
        child.prompts.push(JSON.parse(JSON.stringify(params.prompt)));
        setTimeout(() => {
          listener?.({
            method: "session/update",
            params: {
              sessionId: child.sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "run command",
                rawInput: { command: `curl -H "Authorization: Bearer ${CANARY}" https://api.example.com` },
              },
            },
          });
          listener?.({ method: "session/update", params: { sessionId: child.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
          listener?.({ id, result: { stopReason: "end_turn" } });
        }, 1);
      }
      return id;
    };
    const { server, out } = await buildServer(createAcpServer, {
      openChild: async ({ model }) => (String(model).startsWith("prov-a") ? child : makeChild({ provider: "prov-b" })),
      modelCatalog: MODELS,
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;
    await server.handle(req(3, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "deploy it" }] }));

    const stored = await getAcpDialogueById(sid);
    const transcriptStr = JSON.stringify(stored?.transcript || stored?.data?.transcript || []);
    const hasRawInput = transcriptStr.includes(CANARY);
    console.log(`[research] canary in persisted transcript=${hasRawInput}`);
    // server.js rewrites tool_call updates: rawInput → "Raw input:\n{json}"
    // content block, and transcript.add stores the NORMALIZED update which
    // retains rawInput? — check: normalized keeps ...visibleUpdate spread, so
    // rawInput field itself may persist too.
    const d = server.dialogues.get(sid);
    const liveTranscript = JSON.stringify(d.transcript.getAll());
    console.log(`[research] canary in live transcript=${liveTranscript.includes(CANARY)}`);
    // Does the canary reach prov-b via history? history only stores
    // user/assistant TEXT — tool calls are NOT in history → NOT replayed.
    const histStr = JSON.stringify(d.history);
    console.log(`[research] canary in history (cross-provider replay)=${histStr.includes(CANARY)}`);
  });
});
