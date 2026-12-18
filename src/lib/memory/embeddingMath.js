/**
 * Vector helpers for memory search (phase C2).
 *
 * Embeddings are stored as float32 blobs and compared with brute-force cosine
 * similarity: the pilot memory is measured in thousands of rows, so an ANN
 * index would add a dependency without changing the answer. Everything here is
 * pure so the ranking rules are testable without a provider or a database.
 */

/**
 * Float32Array/array → Buffer for a BLOB column.
 *
 * Goes through the view's own byteOffset/length: a Float32Array can be a window
 * into a larger buffer, and serializing the whole buffer would silently store
 * neighbouring values.
 */
export function floatsToBlob(values) {
  const arr = values instanceof Float32Array ? values : Float32Array.from(values || []);
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  return Buffer.from(bytes);
}

/** BLOB → Float32Array, or null when missing/misaligned. */
export function blobToFloats(blob) {
  if (!blob) return null;
  const bytes = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (!bytes.byteLength || bytes.byteLength % 4 !== 0) return null;
  // Copy into a fresh, aligned buffer: the stored bytes may start at an odd
  // offset in the driver's own buffer.
  const copy = Uint8Array.from(bytes);
  return new Float32Array(copy.buffer);
}

/**
 * Cosine similarity of two vectors.
 *
 * Returns 0 for anything that cannot be compared honestly: different
 * dimensions (a model change), an empty or zero vector, non-finite values.
 * Callers treat 0 as "no signal", which is exactly what it is.
 */
export function cosineSimilarity(a, b) {
  const x = a instanceof Float32Array ? a : Float32Array.from(a || []);
  const y = b instanceof Float32Array ? b : Float32Array.from(b || []);
  if (!x.length || x.length !== y.length) return 0;
  let dot = 0;
  let normX = 0;
  let normY = 0;
  for (let i = 0; i < x.length; i += 1) {
    const xi = x[i];
    const yi = y[i];
    if (!Number.isFinite(xi) || !Number.isFinite(yi)) return 0;
    dot += xi * yi;
    normX += xi * xi;
    normY += yi * yi;
  }
  if (normX <= 0 || normY <= 0) return 0;
  return dot / Math.sqrt(normX * normY);
}

/**
 * Score candidate rows against a query vector, best first.
 *
 * Rows carry `embedding` (BLOB) and are returned without it, with `similarity`
 * added. Non-positive similarities are dropped: a negative cosine is closer to
 * "unrelated" than to "relevant", and injecting it as memory would be noise.
 * Rows of another dimension are skipped rather than compared.
 *
 * @param {Float32Array|number[]} query
 * @param {Array<object>} rows
 * @param {number} limit
 */
export function rankBySimilarity(query, rows, limit = 10) {
  const q = query instanceof Float32Array ? query : Float32Array.from(query || []);
  if (!q.length) return [];
  const scored = [];
  for (const row of rows || []) {
    const vec = blobToFloats(row?.embedding);
    if (!vec || vec.length !== q.length) continue;
    const similarity = cosineSimilarity(q, vec);
    if (!(similarity > 0)) continue;
    const { embedding: _embedding, ...rest } = row;
    scored.push({ ...rest, similarity });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, Math.max(0, Number(limit) || 10));
}

/**
 * Resolve with the promise's value, or with `fallback` after `ms`.
 *
 * The losing promise is not cancelled: callers use this to bound latency, not
 * to abort work, and an abandoned fetch settles on its own connect timeout.
 */
export function withDeadline(promise, ms, fallback = null) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Merge semantic and lexical hits into one list.
 *
 * Vector hits come first (they answer the meaning of the query), lexical hits
 * that the vector pass missed follow (they answer exact tokens the embedding
 * may blur, e.g. an error code). A hit present in both keeps its vector place
 * and is marked `match: "hybrid"`; ordering never depends on comparing a cosine
 * with a bm25 score, which are not on the same scale.
 *
 * @param {Array<{id:number}>} lexical
 * @param {Array<{id:number}>} vector
 * @param {number} limit
 */
export function mergeHybridResults(lexical, vector, limit = 10) {
  const lex = Array.isArray(lexical) ? lexical : [];
  const vec = Array.isArray(vector) ? vector : [];
  const lexIds = new Set(lex.map((hit) => hit?.id).filter((id) => id !== undefined));
  const out = [];
  const seen = new Set();
  const push = (hit, match) => {
    if (!hit || hit.id === undefined || seen.has(hit.id)) return;
    seen.add(hit.id);
    out.push({ ...hit, match });
  };
  for (const hit of vec) push(hit, lexIds.has(hit?.id) ? "hybrid" : "vector");
  for (const hit of lex) push(hit, "lexical");
  return out.slice(0, Math.max(0, Number(limit) || 10));
}
