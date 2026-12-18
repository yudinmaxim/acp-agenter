// Relevant-memory injection (C3): the shape and budget of the prompt block.
//
// The async part (settings + search) is fail-open by design, so what is worth
// pinning here is what actually reaches the model: header, one line per card,
// an independent budget, and a cache key that distinguishes prompts.

import { describe, it, expect } from "vitest";
import {
  MAX_CARD_CHARS,
  RELEVANT_LIMITS,
  clampSetting,
  formatRelevantMemoryBlock,
  relevantCacheKey,
} from "@/lib/memory/relevantMemoryFormat";

describe("formatting the relevant-memory block", () => {
  it("renders a header and one line per card, digest-style", () => {
    const block = formatRelevantMemoryBlock([
      { kind: "decision", title: "Storage", content: "SQLite is the source of truth" },
      { kind: "gotcha", title: "FTS", content: "trigram needs 3+ chars" },
    ]);
    expect(block).toContain("[Relevant memory");
    expect(block).toContain("- [decision] Storage: SQLite is the source of truth");
    expect(block).toContain("- [gotcha] FTS: trigram needs 3+ chars");
  });

  it("is empty when there is nothing to inject", () => {
    expect(formatRelevantMemoryBlock([])).toBe("");
    expect(formatRelevantMemoryBlock(null)).toBe("");
    expect(formatRelevantMemoryBlock([{}, { title: "" }])).toBe("");
  });

  it("stops at the budget instead of overshooting", () => {
    const cards = Array.from({ length: 20 }, (_, i) => ({
      kind: "fact",
      title: `card ${i}`,
      content: "x".repeat(100),
    }));
    const block = formatRelevantMemoryBlock(cards, { maxChars: 300 });
    expect(block.length).toBeLessThanOrEqual(300 + 120); // header is fixed
    const lines = block.split("\n").slice(1);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(20);
  });

  it("cuts a single oversized card with an explicit ellipsis", () => {
    const block = formatRelevantMemoryBlock([{ kind: "note", content: "y".repeat(1000) }]);
    const line = block.split("\n")[1];
    expect(line.length).toBeLessThanOrEqual(MAX_CARD_CHARS + 20);
    expect(line.endsWith("…")).toBe(true);
  });
});

describe("cache key and setting bounds", () => {
  it("keys the cache by project and prompt", () => {
    const a = relevantCacheKey("/proj", "how does cancel work");
    expect(relevantCacheKey("/proj", "how does cancel work")).toBe(a);
    expect(relevantCacheKey("/proj", "how does cancel work ")).toBe(a);
    expect(relevantCacheKey("/proj", "another question")).not.toBe(a);
    expect(relevantCacheKey("/other", "how does cancel work")).not.toBe(a);
  });

  it("clamps numeric settings into their limits", () => {
    expect(clampSetting(0, RELEVANT_LIMITS.topK)).toBe(1);
    expect(clampSetting(99, RELEVANT_LIMITS.topK)).toBe(10);
    expect(clampSetting("4", RELEVANT_LIMITS.topK)).toBe(4);
    expect(clampSetting(undefined, RELEVANT_LIMITS.topK)).toBe(3);
    expect(clampSetting("junk", RELEVANT_LIMITS.maxChars)).toBe(1200);
    // Recall deadline is capped at 3s: it sits in front of every prompt.
    expect(clampSetting(10, RELEVANT_LIMITS.recallTimeoutMs)).toBe(250);
    expect(clampSetting(99999, RELEVANT_LIMITS.recallTimeoutMs)).toBe(3000);
  });
});
