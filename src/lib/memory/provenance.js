/**
 * Provenance for memory cards.
 *
 * A card is edited over time (`memory_correct`, MCP remembers, harvested
 * turns), and it will eventually be replicated between machines. To tell two
 * versions of "the same" card apart we need more than the row id: a hash of
 * what the card actually says, the hash it replaced, and where it came from.
 * All of it lives in the existing `meta` JSON column, so no schema change and
 * the FTS/vector columns stay untouched.
 */

import crypto from "node:crypto";

/** Short stable hash of a card's searchable text. */
export function memoryContentHash(title, content) {
  return crypto
    .createHash("sha256")
    .update(`${title || ""}\n${content || ""}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Stamp provenance onto a card's meta without dropping the caller's fields.
 *
 * `supersedes` records the hash of the content this version replaced, so a
 * later sync can see that B came after A even if A's row is gone. It is only
 * set when the content actually changed; re-stamping the same text keeps the
 * old value.
 *
 * @param {object|string|null} meta existing meta (object or JSON string)
 * @param {object} options
 * @returns {object} new meta object
 */
export function stampProvenance(meta, {
  source = null,
  sourceRef = null,
  title = "",
  content = "",
  previousHash = null,
  now = new Date().toISOString(),
} = {}) {
  let base = {};
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    base = { ...meta };
  } else if (typeof meta === "string" && meta.trim()) {
    try {
      const parsed = JSON.parse(meta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed;
    } catch {
      /* keep the card rather than failing on a malformed legacy meta */
    }
  }

  const contentHash = memoryContentHash(title, content);
  const supersedes = previousHash && previousHash !== contentHash
    ? previousHash
    : base.supersedes || null;
  const previousProvenance = base.provenance && typeof base.provenance === "object" ? base.provenance : {};

  return {
    ...base,
    contentHash,
    ...(supersedes ? { supersedes } : {}),
    provenance: {
      ...previousProvenance,
      source: source ?? previousProvenance.source ?? null,
      sourceRef: sourceRef ?? previousProvenance.sourceRef ?? null,
      updatedAt: now,
    },
  };
}

/**
 * Read provenance back from a card (meta first, columns as the fallback for
 * rows written before the stamping existed).
 *
 * @returns {{version:number, contentHash:?string, supersedes:?string, source:?string, sourceRef:?string, updatedAt:?string}}
 */
export function readProvenance(row) {
  const meta = row?.meta && typeof row.meta === "object" && !Array.isArray(row.meta) ? row.meta : {};
  const provenance = meta.provenance && typeof meta.provenance === "object" ? meta.provenance : {};
  return {
    version: Number(row?.revision) || 0,
    contentHash: typeof meta.contentHash === "string" ? meta.contentHash : null,
    supersedes: typeof meta.supersedes === "string" ? meta.supersedes : null,
    source: provenance.source ?? row?.source ?? null,
    sourceRef: provenance.sourceRef ?? row?.sourceRef ?? null,
    updatedAt: provenance.updatedAt || row?.updatedAt || null,
  };
}
