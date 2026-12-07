// §13.0a scenario 4 — FTS5 trigram prototype on the REAL db adapter
// (driver chain on Node 24 → node:sqlite). Temp DATA_DIR, fictional data.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-fts-"));

let getAdapter;

beforeAll(async () => {
  ({ getAdapter } = await import("../../src/lib/db/driver.js"));
});

async function setup() {
  const db = await getAdapter();
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS memFts USING fts5(
    project_root UNINDEXED, title, content,
    tokenize = 'trigram'
  )`);
  return db;
}

const ins = (db, root, title, content) =>
  db.run("INSERT INTO memFts(project_root, title, content) VALUES (?,?,?)", [root, title, content]);

function match(db, q, root) {
  // naive MATCH — research only; production needs escaping
  try {
    return db.all(
      "SELECT rowid, title, bm25(memFts) AS score FROM memFts WHERE memFts MATCH ? AND project_root = ? ORDER BY score",
      [q, root],
    );
  } catch (e) {
    return { error: e.message };
  }
}

describe("S4 — FTS5 trigram prototype", () => {
  it("driver + sqlite version", async () => {
    const db = await setup();
    const v = db.get("SELECT sqlite_version() AS v");
    console.log(`[research] sqlite_version=${v.v}`);
    expect(v.v).toBeTruthy();
  });

  it("cyrillic substring 'ивет' finds 'привет'", async () => {
    const db = await setup();
    ins(db, "/p1", "greeting", "скажи привет пользователю");
    const r = match(db, '"ивет"', "/p1");
    console.log(`[research] MATCH '"ивет"' → ${JSON.stringify(r)}`);
    expect(Array.isArray(r) && r.length).toBe(1);
  });

  it("1–2 char queries: trigram cannot match — document behaviour", async () => {
    const db = await setup();
    ins(db, "/p1", "ab", "xx yy zz");
    for (const q of ["x", "xx", "yy"]) {
      const r = match(db, `"${q}"`, "/p1");
      console.log(`[research] MATCH '${q}' → ${JSON.stringify(r)}`);
    }
    // trigram needs ≥3 chars; expect error or empty — record which
  });

  it("special characters in query — MATCH syntax errors?", async () => {
    const db = await setup();
    ins(db, "/p1", "t", "use npm run build:prod and C++ templates");
    for (const q of ['"npm run"', '"C++"', '"build:prod"', '"*"', '"AND"', '"a" AND "b"']) {
      const r = match(db, q, "/p1");
      console.log(`[research] MATCH ${q} → ${Array.isArray(r) ? r.length + " rows" : JSON.stringify(r)}`);
    }
  });

  it("project isolation via project_root column", async () => {
    const db = await setup();
    ins(db, "/p1", "shared-term", "deploy to staging");
    ins(db, "/p2", "shared-term", "deploy to staging");
    const r1 = match(db, '"deploy"', "/p1");
    const r2 = match(db, '"deploy"', "/p2");
    expect(r1.length).toBe(1);
    expect(r2.length).toBe(1);
    // confirm they are different rows
    expect(r1[0].rowid).not.toBe(r2[0].rowid);
  });

  it("update/delete propagation to FTS index", async () => {
    const db = await setup();
    ins(db, "/p1", "mutable", "old-token-alpha");
    expect(match(db, '"alpha"', "/p1").length).toBe(1);
    // FTS5 external-content vs standalone: plain fts5 table delete by rowid
    db.run("DELETE FROM memFts WHERE rowid = (SELECT rowid FROM memFts WHERE title='mutable')");
    console.log(`[research] after delete MATCH '"alpha"' → ${JSON.stringify(match(db, '"alpha"', "/p1"))}`);
    expect(match(db, '"alpha"', "/p1").length).toBe(0);
  });

  it("snippet() and highlight for context cards", async () => {
    const db = await setup();
    ins(db, "/p1", "ports", "the gateway listens on port 20128 by default");
    const rows = db.all(
      "SELECT snippet(memFts, 2, '<b>', '</b>', '…', 8) AS snip FROM memFts WHERE memFts MATCH ? AND project_root=?",
      ['"20128"', "/p1"],
    );
    console.log(`[research] snippet → ${JSON.stringify(rows)}`);
    expect(rows[0].snip).toContain("20128");
  });
});
