// projectMemory repo — pilot project memory (SPEC §13, phase B).
//
// Storage: `projectMemory` table (see schema.js) + `projectMemoryFts`, an
// FTS5 trigram index created lazily because virtual tables cannot be
// expressed through the generic TABLES sync. Adapters without FTS5 (e.g. a
// minimal sql.js build) degrade to LIKE search — callers get results either
// way, just slower/lexically weaker.
//
// Secrets: content is redacted on WRITE (unlike acpDialogues.history, which
// stays raw for fidelity) — memory is designed to be shared across providers
// and exported, so it must not become a secret store. Best-effort only.

import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { redactSecrets } from "../../secretRedaction.js";
import { isLowValuePrompt, isLowValueTurnRow } from "../../memory/turnFilter.js";
import { cosineSimilarity, embedMemoryText } from "../../memory/embeddings.js";

const SCOPES = new Set(["project", "thread"]);
const FTS_MIN_TOKEN = 3;

let ftsAvailable = null; // null = unchecked, true/false after first probe

async function ensureFts(db) {
  if (ftsAvailable !== null) return ftsAvailable;
  try {
    db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS projectMemoryFts USING fts5(
      project_root UNINDEXED, title, content, tokenize='trigram'
    )`);
    ftsAvailable = true;
  } catch {
    ftsAvailable = false;
  }
  return ftsAvailable;
}

function rowToMemory(row) {
  if (!row) return null;
  return { ...row, meta: parseJson(row.meta, null) };
}

function now() {
  return new Date().toISOString();
}

function embeddingText(title, content) {
  return [title, content].filter(Boolean).join("\n\n").slice(0, 12_000);
}

async function indexMemoryEmbedding(id, title, content, expectedUpdatedAt) {
  try {
    const result = await embedMemoryText(embeddingText(title, content));
    const db = await getAdapter();
    const current = db.get("SELECT updatedAt FROM projectMemory WHERE id = ?", [id]);
    if (!current || current.updatedAt !== expectedUpdatedAt) return;
    if (!result) {
      db.run("DELETE FROM projectMemoryEmbeddings WHERE memoryId = ?", [id]);
      return;
    }
    db.run(
      `INSERT INTO projectMemoryEmbeddings(memoryId, model, dimensions, embedding, updatedAt)
       VALUES(?,?,?,?,?) ON CONFLICT(memoryId) DO UPDATE SET model=excluded.model,
       dimensions=excluded.dimensions, embedding=excluded.embedding, updatedAt=excluded.updatedAt`,
      [id, result.model, result.vector.length, JSON.stringify(result.vector), now()],
    );
  } catch (error) {
    // Embeddings are an optional search accelerator. Provider/account failures
    // must not make memory writes or agent turns fail.
    console.warn(`[Memory] embedding index failed for #${id}: ${error?.message || error}`);
  }
}

/**
 * Insert a memory record. content is secret-redacted before storage.
 * sourceRef gives idempotent upserts for harvested turns.
 */
export async function addMemory({
  projectRoot,
  zedSessionId = null,
  scope = "project",
  kind = "note",
  title = "",
  content,
  meta = null,
  source = null,
  sourceRef = null,
  status = "active",
  revision = 0,
  validFrom = null,
  validTo = null,
}) {
  if (!projectRoot || typeof content !== "string" || !content.trim()) {
    throw new Error("addMemory requires projectRoot and non-empty content");
  }
  const db = await getAdapter();
  const ts = now();
  const cleanContent = redactSecrets(content);
  const cleanTitle = redactSecrets(title || "");
  // meta is free-form JSON from the API/MCP; redact it too so a decision note
  // cannot smuggle a credential into a table meant to be shareable.
  const cleanMeta = meta == null
    ? null
    : redactSecrets(typeof meta === "string" ? meta : stringifyJson(meta));

  const existing = sourceRef
    ? db.get("SELECT id FROM projectMemory WHERE sourceRef = ?", [sourceRef])
    : null;
  let id;
  if (existing) {
    id = existing.id;
    db.run(
      `UPDATE projectMemory SET zedSessionId=?, scope=?, kind=?, title=?, content=?, meta=?, source=?,
       status=?, revision=?, validFrom=?, validTo=?, updatedAt=? WHERE id=?`,
      [zedSessionId, SCOPES.has(scope) ? scope : "project", kind, cleanTitle, cleanContent, cleanMeta,
       source, status, revision, validFrom, validTo, ts, id],
    );
  } else {
    const r = db.run(
      `INSERT INTO projectMemory(projectRoot, zedSessionId, scope, kind, title, content, meta, source,
        sourceRef, status, revision, validFrom, validTo, createdAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [projectRoot, zedSessionId, SCOPES.has(scope) ? scope : "project", kind, cleanTitle,
       cleanContent, cleanMeta, source, sourceRef, status, revision, validFrom, validTo, ts, ts],
    );
    id = r.lastInsertRowid;
  }

  // A stale vector must never survive a failed/disabled re-embedding after
  // memory content changes.
  db.run("DELETE FROM projectMemoryEmbeddings WHERE memoryId = ?", [id]);

  if (await ensureFts(db)) {
    // Keep the FTS row in sync: delete-then-insert is simplest and correct
    // for both the insert and update paths (FTS5 has no UPDATE).
    db.run("DELETE FROM projectMemoryFts WHERE rowid = ?", [id]);
    db.run("INSERT INTO projectMemoryFts(rowid, project_root, title, content) VALUES (?,?,?,?)",
      [id, projectRoot, cleanTitle, cleanContent]);
  }
  // Start after the durable write; do not make a conversation wait for a
  // provider call. The promise has its own catch/fail-open boundary.
  void indexMemoryEmbedding(id, cleanTitle, cleanContent, ts);
  return { id };
}

/**
 * Harvest one completed dialogue turn as a thread-scoped memory row.
 * Idempotent via sourceRef = `${zedSessionId}:${historyIndex}`.
 */
export async function addTurnMemory({ zedSessionId, projectRoot, provider, userText, assistantText, historyIndex }) {
  const user = (userText || "").slice(0, 2000);
  const assistant = (assistantText || "").slice(0, 4000);
  // Skip bare acknowledgements/continuations ("давай", "продолжай",
  // "кидай коммит"): they pollute recent-work memory without adding facts.
  if (!user || isLowValuePrompt(user)) return null;
  const content = `User: ${user}\nAssistant: ${assistant}`;
  return addMemory({
    projectRoot,
    zedSessionId,
    scope: "thread",
    kind: "turn",
    title: user.slice(0, 80) || "(empty prompt)",
    content,
    source: provider || null,
    sourceRef: `${zedSessionId}:${historyIndex}`,
    status: "active",
  });
}

function buildMatchQuery(q) {
  // Token-OR strategy: whole-question phrase MATCH scored 0/8 in research;
  // per-token phrases recover most lexical hits. Tokens <3 chars can't be
  // trigram-matched and are dropped here (LIKE fallback covers them).
  const tokens = String(q || "")
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= FTS_MIN_TOKEN);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

/**
 * Search project memory. Trigram FTS with token-OR when available; LIKE
 * fallback for short queries, FTS-less adapters, or MATCH errors.
 */
export async function searchMemory({ projectRoot, q, scope = null, kinds = null, status = null, limit = 10 } = {}) {
  const db = await getAdapter();
  const lim = Math.min(Math.max(1, Number(limit) || 10), 50);
  const filters = ["projectRoot = ?"];
  const params = [projectRoot];
  if (scope) { filters.push("scope = ?"); params.push(scope); }
  if (status) { filters.push("status = ?"); params.push(status); }
  if (Array.isArray(kinds) && kinds.length) {
    filters.push(`kind IN (${kinds.map(() => "?").join(",")})`);
    params.push(...kinds);
  }
  const where = filters.join(" AND ");

  const ftsOk = await ensureFts(db);
  const match = ftsOk ? buildMatchQuery(q) : null;
  let lexicalRows = [];

  // FTS path: project_root is a column inside the FTS table itself.
  if (match) {
    try {
      const extra = [];
      const extraParams = [];
      if (scope) { extra.push("m.scope = ?"); extraParams.push(scope); }
      if (status) { extra.push("m.status = ?"); extraParams.push(status); }
      if (Array.isArray(kinds) && kinds.length) {
        extra.push(`m.kind IN (${kinds.map(() => "?").join(",")})`);
        extraParams.push(...kinds);
      }
      const rows = db.all(
        `SELECT m.*, bm25(projectMemoryFts) AS score
         FROM projectMemoryFts
         JOIN projectMemory m ON m.id = projectMemoryFts.rowid
         WHERE projectMemoryFts MATCH ?
           AND projectMemoryFts.project_root = ?
           ${extra.length ? "AND " + extra.join(" AND ") : ""}
         ORDER BY score LIMIT ?`,
        [match, projectRoot, ...extraParams, lim],
      );
      lexicalRows = rows.map((r) => ({ ...rowToMemory(r), score: r.score, searchSource: "fts" }));
    } catch { /* fall through to LIKE */ }
  }

  // LIKE fallback — also covers queries with no ≥3-char tokens.
  if (!lexicalRows.length) {
    const like = `%${String(q || "").replace(/[%_]/g, "")}%`;
    const rows = db.all(
      `SELECT * FROM projectMemory WHERE ${where} AND (title LIKE ? OR content LIKE ?) ORDER BY updatedAt DESC LIMIT ?`,
      [...params, like, like, lim],
    );
    lexicalRows = rows.map((row) => ({ ...rowToMemory(row), searchSource: "fts" }));
  }

  const { getSettings } = await import("./settingsRepo.js");
  const embeddingSetting = (await getSettings()).memory?.embeddingModel?.trim();
  if (!embeddingSetting || !String(q || "").trim()) return lexicalRows;
  try {
    const queryEmbedding = await embedMemoryText(String(q).slice(0, 12_000), embeddingSetting, { timeoutMs: 4_000 });
    if (!queryEmbedding) return lexicalRows;
    const candidates = db.all(
      `SELECT m.*, e.embedding AS vectorJson FROM projectMemory m
       JOIN projectMemoryEmbeddings e ON e.memoryId=m.id
       WHERE ${where} AND e.model=? AND e.dimensions=?`,
      [...params, queryEmbedding.model, queryEmbedding.vector.length],
    );
    const vectorRows = candidates
      .map((row) => {
        let vector;
        try { vector = JSON.parse(row.vectorJson); } catch { return null; }
        const score = cosineSimilarity(queryEmbedding.vector, vector);
        return score == null ? null : { ...rowToMemory(row), score, searchSource: "vector" };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .slice(0, lim);

    // Reciprocal-rank fusion avoids comparing unrelated cosine and BM25 scales.
    const merged = new Map();
    const addRanked = (rows, weight) => rows.forEach((row, index) => {
      const current = merged.get(row.id) || { ...row, score: 0, searchSources: [] };
      current.score += weight / (60 + index + 1);
      if (!current.searchSources.includes(row.searchSource)) current.searchSources.push(row.searchSource);
      merged.set(row.id, current);
    });
    addRanked(vectorRows, 1);
    addRanked(lexicalRows, 1);
    return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, lim);
  } catch (error) {
    console.warn(`[Memory] vector search unavailable; using FTS: ${error?.message || error}`);
    return lexicalRows;
  }
}

/** Rebuild embeddings for active and archived rows, sequentially to limit provider load. */
export async function reindexMemoryEmbeddings({ afterId = 0, projectRoot = null } = {}) {
  const db = await getAdapter();
  const { getSettings } = await import("./settingsRepo.js");
  const model = (await getSettings()).memory?.embeddingModel || "";
  if (!model) throw new Error("Embedding model is disabled");
  const filters = ["m.id>?", "e.memoryId IS NULL"];
  const params = [model, Math.max(0, Number(afterId) || 0)];
  if (projectRoot) { filters.push("m.projectRoot=?"); params.push(projectRoot); }
  const rows = db.all(
    `SELECT m.id,m.title,m.content FROM projectMemory m
     LEFT JOIN projectMemoryEmbeddings e ON e.memoryId=m.id AND e.model=?
     WHERE ${filters.join(" AND ")} ORDER BY m.id LIMIT 1`,
    params,
  );
  const row = rows[0];
  if (!row) return { done: true, afterId: Math.max(0, Number(afterId) || 0), indexed: 0, failed: 0 };
  try {
    const result = await embedMemoryText(embeddingText(row.title, row.content));
    if (!result) throw new Error("Embedding model is disabled");
    const current = db.get("SELECT title,content FROM projectMemory WHERE id=?", [row.id]);
    if (!current || current.title !== row.title || current.content !== row.content) {
      return { done: false, afterId: row.id, indexed: 0, failed: 0 };
    }
    db.run(
      `INSERT INTO projectMemoryEmbeddings(memoryId,model,dimensions,embedding,updatedAt) VALUES(?,?,?,?,?)
       ON CONFLICT(memoryId) DO UPDATE SET model=excluded.model,dimensions=excluded.dimensions,
       embedding=excluded.embedding,updatedAt=excluded.updatedAt`,
      [row.id, result.model, result.vector.length, JSON.stringify(result.vector), now()],
    );
    return { done: false, afterId: row.id, indexed: 1, failed: 0 };
  } catch (error) {
    console.warn(`[Memory] reindex failed for #${row.id}: ${error?.message || error}`);
    return { done: false, afterId: row.id, indexed: 0, failed: 1, lastError: String(error?.message || error) };
  }
}

export async function listMemory({ projectRoot, scope = null, kind = null, status = "active", limit = 100 } = {}) {
  const db = await getAdapter();
  const filters = ["projectRoot = ?"];
  const params = [projectRoot];
  if (scope) { filters.push("scope = ?"); params.push(scope); }
  if (kind) { filters.push("kind = ?"); params.push(kind); }
  if (status) { filters.push("status = ?"); params.push(status); }
  const rows = db.all(
    `SELECT * FROM projectMemory WHERE ${filters.join(" AND ")} ORDER BY updatedAt DESC LIMIT ?`,
    [...params, Math.min(Math.max(1, Number(limit) || 100), 500)],
  );
  return rows.map(rowToMemory);
}

export async function listMemoryProjects() {
  const db = await getAdapter();
  return db.all(
    "SELECT DISTINCT projectRoot FROM projectMemory ORDER BY projectRoot",
  ).map((row) => row.projectRoot);
}

export async function getMemory(id) {
  const db = await getAdapter();
  return rowToMemory(db.get("SELECT * FROM projectMemory WHERE id = ?", [id]));
}

export async function updateMemoryStatus(id, status) {
  const db = await getAdapter();
  db.run("UPDATE projectMemory SET status = ?, updatedAt = ? WHERE id = ?", [status, now(), id]);
  return getMemory(id);
}

export async function removeMemory(id) {
  const db = await getAdapter();
  db.run("DELETE FROM projectMemory WHERE id = ?", [id]);
  db.run("DELETE FROM projectMemoryEmbeddings WHERE memoryId = ?", [id]);
  if (await ensureFts(db)) {
    try { db.run("DELETE FROM projectMemoryFts WHERE rowid = ?", [id]); } catch {}
  }
}

/**
 * Delete auto-harvested turns whose prompt is only filler ("давай",
 * "продолжай", "кидай коммит"). Manual cleanup for rows harvested before the
 * write-time filter was added; dryRun only reports the matched ids.
 */
export async function cleanupJunkTurns({ projectRoot, dryRun = false } = {}) {
  if (!projectRoot) throw new Error("cleanupJunkTurns requires projectRoot");
  const db = await getAdapter();
  const rows = db.all(
    "SELECT * FROM projectMemory WHERE projectRoot = ? AND scope = 'thread' AND kind = 'turn'",
    [projectRoot],
  );
  const ids = rows
    .filter((row) => isLowValueTurnRow(rowToMemory(row)))
    .map((row) => row.id);
  if (dryRun) return { matched: ids.length, removed: 0, ids };
  for (const id of ids) await removeMemory(id);
  return { matched: ids.length, removed: ids.length, ids };
}

/**
 * Compact "current truth" digest for session injection: project-scope facts
 * plus the most recent turns across sessions of the same project root.
 * Bounded so it can ride along in a prompt prefix.
 */
export async function digestMemory({ projectRoot, maxChars = 1800, turnLimit = 8 } = {}) {
  const project = await listMemory({ projectRoot, scope: "project", limit: 20 });
  // Fetch a wider window before filtering: if the newest rows are all junk,
  // older meaningful turns should still fill the budget.
  const recentTurns = await listMemory({
    projectRoot,
    scope: "thread",
    kind: "turn",
    limit: Math.max(turnLimit * 5, 50),
  });
  const turns = recentTurns.filter((m) => !isLowValueTurnRow(m)).slice(0, turnLimit);
  // The structure card is a one-screen map, not a fact: keep it first and
  // bounded so it does not crowd decisions and facts out of the budget.
  const structure = project.filter((m) => m.kind === "structure");
  const facts = project.filter((m) => m.kind !== "structure");
  const sections = [];
  if (structure.length) {
    sections.push("Project structure:");
    for (const m of structure.slice(0, 2)) {
      // The scanner map is multi-line Markdown; a bullet prefix would break
      // its layout. Give it the widest slice of the budget — orientation is
      // what saves the most exploration turns.
      sections.push((m.content || "").slice(0, 700));
    }
  }
  if (facts.length) {
    sections.push("Project memory:");
    for (const m of facts) {
      const chosen = m.kind === "decision" && m.meta?.chosen ? ` (chosen: ${m.meta.chosen})` : "";
      sections.push(`- [${m.kind}] ${m.title || ""}${chosen}: ${(m.content || "").slice(0, 200)}`);
    }
  }
  if (turns.length) {
    sections.push("Recent work:");
    for (const m of turns) {
      sections.push(`- ${m.title || m.content.slice(0, 80)}`);
    }
  }
  let out = sections.join("\n");
  if (out.length > maxChars) out = out.slice(0, maxChars - 1) + "…";
  return out;
}
