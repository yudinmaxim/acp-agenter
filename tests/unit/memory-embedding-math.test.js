// Memory vector search: the ranking rules, without a provider or a database.
//
// The embedding call itself is fail-open by design (a provider outage must
// leave FTS search untouched), so what is worth pinning here is the part that
// decides what the operator sees when it does work: cosine on float32 blobs,
// which rows qualify, and how semantic and lexical hits merge.

import { describe, it, expect } from "vitest";
import {
  blobToFloats,
  cosineSimilarity,
  floatsToBlob,
  mergeHybridResults,
  rankBySimilarity,
  withDeadline,
} from "@/lib/memory/embeddingMath";

describe("float32 blobs", () => {
  it("round-trips a vector", () => {
    const vector = new Float32Array([0.5, -1.25, 3]);
    const back = blobToFloats(floatsToBlob(vector));
    expect(Array.from(back)).toEqual([0.5, -1.25, 3]);
  });

  it("serializes only the view's window, not the whole buffer", () => {
    const buffer = new Float32Array([9, 9, 1, 2, 9]);
    const view = buffer.subarray(2, 4);
    expect(Array.from(blobToFloats(floatsToBlob(view)))).toEqual([1, 2]);
  });

  it("rejects missing or misaligned blobs instead of guessing", () => {
    expect(blobToFloats(null)).toBeNull();
    expect(blobToFloats(Buffer.from([1, 2, 3]))).toBeNull();
  });
});

describe("cosine similarity", () => {
  it("is 1 for the same direction, 0 orthogonal, -1 opposite", () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1);
  });

  it("returns no signal for mismatched dimensions or zero vectors", () => {
    // A model change alters the dimension: comparing anyway would be noise.
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });
});

describe("ranking stored vectors", () => {
  const row = (id, values) => ({ id, title: `row ${id}`, embedding: floatsToBlob(Float32Array.from(values)) });

  it("orders by similarity, drops non-positive hits and strips the blob", () => {
    const ranked = rankBySimilarity(
      [1, 0],
      [row(1, [0.2, 1]), row(2, [1, 0]), row(3, [-1, 0])],
      10,
    );
    expect(ranked.map((r) => r.id)).toEqual([2, 1]);
    expect(ranked[0].embedding).toBeUndefined();
    expect(ranked[0].similarity).toBeCloseTo(1);
  });

  it("skips rows of another dimension and honours the limit", () => {
    const ranked = rankBySimilarity([1, 0], [row(1, [1, 0, 0]), row(2, [0.9, 0.1]), row(3, [1, 0])], 1);
    expect(ranked.map((r) => r.id)).toEqual([3]);
  });
});

describe("deadline for the pre-prompt recall", () => {
  it("resolves with the fallback when the work outlives the deadline", async () => {
    const hang = new Promise(() => {});
    await expect(withDeadline(hang, 20, "fallback")).resolves.toBe("fallback");
  });

  it("keeps the real value when it arrives in time", async () => {
    await expect(withDeadline(Promise.resolve("value"), 1000, "fallback")).resolves.toBe("value");
  });
});

describe("merging semantic and lexical hits", () => {
  it("puts vector hits first, dedupes and marks overlap as hybrid", () => {
    const merged = mergeHybridResults(
      [{ id: 1, score: -2 }, { id: 2, score: -1 }],
      [{ id: 3, similarity: 0.9 }, { id: 1, similarity: 0.7 }],
      10,
    );
    expect(merged.map((r) => [r.id, r.match])).toEqual([
      [3, "vector"],
      [1, "hybrid"],
      [2, "lexical"],
    ]);
  });

  it("caps the merged list at the limit", () => {
    const merged = mergeHybridResults([{ id: 1 }, { id: 2 }], [{ id: 3 }], 2);
    expect(merged).toHaveLength(2);
  });
});
