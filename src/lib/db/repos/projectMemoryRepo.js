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
import { floatsToBlob, mergeHybridResults, rankBySimilarity } from "../../memory/embeddingMath.js";
import { recordMemoryEvent } from "../../memory/metrics.js";
import { readProvenance, stampProvenance } from "../../memory/provenance.js";

const SCOPES = new Set(["project", "thread"]);
const FTS_MIN_TOKEN = 3;
// Brute-force cosine reads every stored vector of the project; cap the
// candidates at the most recent rows so a huge project cannot turn one search
// into a full-table scan of blobs.
const VECTOR_CANDIDATE_LIMIT = 2000;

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

/**
 * The embeddings module is imported lazily: it reaches the provider/auth
 * stack, and a test or a deployment without a configured model must not pay
 * for loading it.
 */
async function embeddingsModule() {
  try {
    return await import("../../memory/embeddings.js");
  } catch {
    return null;
  }
}

/** Embed one row in the background. Failures leave it lexically searchable. */
async function embedMemoryRow(id, text) {
  const mod = await embeddingsModule();
  const model = await mod?.getEmbeddingModelSetting();
  if (!model) return;
  const vector = (await mod.embedTexts([text]))?.[0];
  if (!vector) return;
  const db = await getAdapter();
  db.run(
    "UPDATE projectMemory SET embedding = ?, embeddingModel = ?, embeddedAt = ? WHERE id = ?",
    [floatsToBlob(vector), model, now(), id],
  );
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
    ? db.get("SELECT id, meta, title, content, revision, source, sourceRef FROM projectMemory WHERE sourceRef = ?", [sourceRef])
    : null;
  // Provenance rides in meta: the hash of what the card says now, the hash it
  // replaced, and the origin. Kept on the same write as the content.
  const stampedMeta = stringifyJson(stampProvenance(parseJson(cleanMeta, null), {
    source,
    sourceRef,
    title: cleanTitle,
    content: cleanContent,
    previousHash: existing ? readProvenance({ ...existing, meta: parseJson(existing.meta, null) }).contentHash : null,
  }));
  let id;
  if (existing) {
    id = existing.id;
    db.run(
      `UPDATE projectMemory SET zedSessionId=?, scope=?, kind=?, title=?, content=?, meta=?, source=?,
       status=?, revision=?, validFrom=?, validTo=?, updatedAt=?,
       embedding=NULL, embeddingModel=NULL, embeddedAt=NULL WHERE id=?`,
      [zedSessionId, SCOPES.has(scope) ? scope : "project", kind, cleanTitle, cleanContent, stampedMeta,
       source, status, revision, validFrom, validTo, ts, id],
    );
  } else {
    const r = db.run(
      `INSERT INTO projectMemory(projectRoot, zedSessionId, scope, kind, title, content, meta, source,
        sourceRef, status, revision, validFrom, validTo, createdAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [projectRoot, zedSessionId, SCOPES.has(scope) ? scope : "project", kind, cleanTitle,
       cleanContent, stampedMeta, source, sourceRef, status, revision, validFrom, validTo, ts, ts],
    );
    id = r.lastInsertRowid;
  }

  if (await ensureFts(db)) {
    // Keep the FTS row in sync: delete-then-insert is simplest and correct
    // for both the insert and update paths (FTS5 has no UPDATE).
    db.run("DELETE FROM projectMemoryFts WHERE rowid = ?", [id]);
    db.run("INSERT INTO projectMemoryFts(rowid, project_root, title, content) VALUES (?,?,?,?)",
      [id, projectRoot, cleanTitle, cleanContent]);
  }

  // Advisory, not awaited: the row is already stored and lexically searchable,
  // and the turn must not wait on a provider call (degradation matrix).
  embedMemoryRow(id, cleanTitle ? `${cleanTitle}\n${cleanContent}` : cleanContent).catch(() => {});
  recordMemoryEvent("writes");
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
  const result = await addMemory({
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
  recordMemoryEvent("turnsHarvested");
  return result;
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
 *
 * With an embedding model configured (or an explicit `queryEmbedding`), the
 * semantic top-K is merged in front of the lexical hits. Any embedding failure
 * silently degrades to the lexical result.
 */
export async function searchMemory({ projectRoot, q, scope = null, kinds = null, status = null, limit = 10, queryEmbedding = null, semantic = true } = {}) {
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

  // FTS path: project_root is a column inside the FTS table itself.
  let lexical = null;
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
      lexical = rows.map((r) => ({ ...rowToMemory(r), score: r.score }));
    } catch { /* fall through to LIKE */ }
  }

  if (!lexical) {
    // LIKE fallback — also covers queries with no ≥3-char tokens.
    const like = `%${String(q || "").replace(/[%_]/g, "")}%`;
    const rows = db.all(
      `SELECT * FROM projectMemory WHERE ${where} AND (title LIKE ? OR content LIKE ?) ORDER BY updatedAt DESC LIMIT ?`,
      [...params, like, like, lim],
    );
    lexical = rows.map(rowToMemory);
  }

  const vector = semantic
    ? await vectorSearch({ db, q, where, params, limit: lim, queryEmbedding })
    : null;
  const merged = vector?.length ? mergeHybridResults(lexical, vector, lim) : lexical;
  recordMemoryEvent("searchCalls");
  if (!merged.length) recordMemoryEvent("searchEmpty");
  recordMemoryEvent(vector?.length ? "hybridMerges" : "searchLexical");
  return merged;
}

/**
 * Semantic top-K over the stored vectors.
 *
 * Returns null when semantic search is off or the provider failed, so the
 * caller keeps the lexical answer. Rows embedded with another model are
 * skipped unless the caller supplied the query vector itself (tests, tools).
 */
async function vectorSearch({ db, q, where, params, limit, queryEmbedding }) {
  try {
    let query = queryEmbedding;
    const mod = await embeddingsModule();
    const model = (await mod?.getEmbeddingModelSetting()) || null;
    if (!query && model && String(q || "").trim()) {
      query = (await mod.embedTexts([String(q)]))?.[0] || null;
    }
    if (!query?.length) return null;

    recordMemoryEvent("searchSemantic");
    const modelFilter = model && !queryEmbedding ? " AND embeddingModel = ?" : "";
    const rows = db.all(
      `SELECT * FROM projectMemory WHERE ${where} AND embedding IS NOT NULL${modelFilter}
       ORDER BY updatedAt DESC LIMIT ?`,
      modelFilter
        ? [...params, model, VECTOR_CANDIDATE_LIMIT]
        : [...params, VECTOR_CANDIDATE_LIMIT],
    );
    return rankBySimilarity(query, rows.map(rowToMemory), limit);
  } catch {
    return null;
  }
}

/**
 * Backfill embeddings for stored memories.
 *
 * Run after setting or changing `memoryEmbeddingModel`: rows without a vector,
 * or with one from another model, are re-embedded in batches. Provider
 * failures are counted, not thrown, so a partial run still saves what
 * succeeded.
 */
export async function indexMemoryEmbeddings({ projectRoot = null, force = false } = {}) {
  const mod = await embeddingsModule();
  const model = await mod?.getEmbeddingModelSetting();
  if (!model) throw new Error("memory embedding model is not configured");
  const db = await getAdapter();
  const filters = [];
  const params = [];
  if (projectRoot) { filters.push("projectRoot = ?"); params.push(projectRoot); }
  if (!force) { filters.push("(embedding IS NULL OR embeddingModel != ?)"); params.push(model); }
  const rows = db.all(
    `SELECT id, title, content FROM projectMemory
     ${filters.length ? "WHERE " + filters.join(" AND ") : ""}
     ORDER BY updatedAt DESC LIMIT 5000`,
    params,
  );
  const BATCH = 32;
  let embedded = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const vectors = await mod.embedTexts(
      batch.map((row) => (row.title ? `${row.title}\n${row.content}` : row.content)),
    );
    if (!vectors) {
      failed += batch.length;
      continue;
    }
    for (let j = 0; j < batch.length; j += 1) {
      const vector = vectors[j];
      if (!vector) {
        failed += 1;
        continue;
      }
      db.run(
        "UPDATE projectMemory SET embedding = ?, embeddingModel = ?, embeddedAt = ? WHERE id = ?",
        [floatsToBlob(vector), model, now(), batch[j].id],
      );
      embedded += 1;
    }
  }
  return { model, scanned: rows.length, embedded, failed };
}

/** How much of the memory has a vector for the configured model. */
export async function memoryEmbeddingStatus({ projectRoot = null } = {}) {
  const mod = await embeddingsModule();
  const model = (await mod?.getEmbeddingModelSetting()) || null;
  const db = await getAdapter();
  const where = projectRoot ? "WHERE projectRoot = ?" : "";
  const params = projectRoot ? [projectRoot] : [];
  const total = db.get(`SELECT COUNT(*) AS n FROM projectMemory ${where}`, params)?.n || 0;
  const embedded =
    db.get(
      `SELECT COUNT(*) AS n FROM projectMemory ${where ? where + " AND" : "WHERE"} embedding IS NOT NULL`,
      params,
    )?.n || 0;
  const current = model
    ? db.get(
        `SELECT COUNT(*) AS n FROM projectMemory ${where ? where + " AND" : "WHERE"} embeddingModel = ?`,
        [...params, model],
      )?.n || 0
    : 0;
  return { model, total, embedded, current };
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

/**
 * Correct a card in place instead of remembering a near-duplicate.
 *
 * Only the given fields change; `mode: "append"` adds to the content rather
 * than replacing it. A correction is a new revision (the FTS row follows the
 * new text and the stale vector is dropped so the next write re-embeds it), but
 * it keeps the card's identity, scope and provenance.
 */
export async function correctMemory({ id, title, content, kind, status, meta, mode = "replace", } = {}) {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error("correctMemory requires a numeric id");
  }
  const db = await getAdapter();
  const existing = db.get("SELECT * FROM projectMemory WHERE id = ?", [numericId]);
  if (!existing) throw new Error(`memory ${numericId} not found`);

  const sets = [];
  const params = [];
  const ts = now();
  if (typeof title === "string") {
    sets.push("title = ?");
    params.push(redactSecrets(title));
  }
  if (typeof content === "string" && content.trim()) {
    const clean = redactSecrets(content);
    sets.push("content = ?");
    params.push(mode === "append" ? `${existing.content}\n\n${clean}` : clean);
  }
  if (typeof kind === "string" && kind.trim()) {
    sets.push("kind = ?");
    params.push(kind.trim());
  }
  if (typeof status === "string" && status.trim()) {
    sets.push("status = ?");
    params.push(status.trim());
  }
  if (meta !== undefined) {
    sets.push("meta = ?");
    params.push(meta == null ? null : redactSecrets(typeof meta === "string" ? meta : stringifyJson(meta)));
  }
  if (!sets.length) {
    throw new Error("correctMemory needs at least one of: title, content, kind, status, meta");
  }

  // A corrected card is a new revision; its old vector no longer describes it.
  sets.push("revision = COALESCE(revision, 0) + 1", "updatedAt = ?",
    "embedding = NULL", "embeddingModel = NULL", "embeddedAt = NULL");
  params.push(ts, numericId);
  db.run(`UPDATE projectMemory SET ${sets.join(", ")} WHERE id = ?`, params);

  const updated = db.get("SELECT * FROM projectMemory WHERE id = ?", [numericId]);
  // Stamp the new version after the edit: hash of the new text, the hash it
  // replaced, and the origin (kept from the card, this is an edit not a fork).
  const stampedMeta = stampProvenance(parseJson(updated.meta, null), {
    source: updated.source,
    sourceRef: updated.sourceRef,
    title: updated.title || "",
    content: updated.content || "",
    previousHash: readProvenance(rowToMemory(existing)).contentHash,
  });
  updated.meta = stringifyJson(stampedMeta);
  db.run("UPDATE projectMemory SET meta = ? WHERE id = ?", [updated.meta, numericId]);
  if (await ensureFts(db)) {
    db.run("DELETE FROM projectMemoryFts WHERE rowid = ?", [numericId]);
    db.run("INSERT INTO projectMemoryFts(rowid, project_root, title, content) VALUES (?,?,?,?)",
      [numericId, updated.projectRoot, updated.title || "", updated.content]);
  }
  recordMemoryEvent("corrections");
  embedMemoryRow(numericId, updated.title ? `${updated.title}\n${updated.content}` : updated.content).catch(() => {});
  return rowToMemory(updated);
}

export async function removeMemory(id) {
  const db = await getAdapter();
  db.run("DELETE FROM projectMemory WHERE id = ?", [id]);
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
