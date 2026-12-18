// Memory provenance: what identifies one version of a card.
//
// meta is the only place where this can live without a schema change, so the
// rules worth pinning are: never lose the caller's meta, hash what the card
// says, record what a version replaced, and fall back to the row columns for
// cards written before stamping existed.

import { describe, it, expect } from "vitest";
import {
  memoryContentHash,
  readProvenance,
  stampProvenance,
} from "@/lib/memory/provenance";

describe("content hash", () => {
  it("is stable and changes with the text", () => {
    const a = memoryContentHash("title", "body");
    expect(memoryContentHash("title", "body")).toBe(a);
    expect(memoryContentHash("title", "other body")).not.toBe(a);
    expect(memoryContentHash("other title", "body")).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("stamping provenance", () => {
  it("keeps the caller's meta and adds hash + origin", () => {
    const meta = stampProvenance(
      { chosen: "SQLite", options: ["SQLite", "JSON"] },
      { source: "agent", sourceRef: "sess:3", title: "Storage", content: "Use SQLite", now: "2026-12-18T10:00:00.000Z" }
    );
    expect(meta.chosen).toBe("SQLite");
    expect(meta.options).toEqual(["SQLite", "JSON"]);
    expect(meta.contentHash).toBe(memoryContentHash("Storage", "Use SQLite"));
    expect(meta.provenance).toEqual({
      source: "agent",
      sourceRef: "sess:3",
      updatedAt: "2026-12-18T10:00:00.000Z",
    });
  });

  it("records supersedes only when the content actually changed", () => {
    const first = stampProvenance(null, { title: "t", content: "v1" });
    const same = stampProvenance(first, { title: "t", content: "v1", previousHash: first.contentHash });
    expect(same.supersedes).toBeUndefined();
    const second = stampProvenance(first, { title: "t", content: "v2", previousHash: first.contentHash });
    expect(second.supersedes).toBe(first.contentHash);
    expect(second.contentHash).not.toBe(first.contentHash);
    // A later stamp keeps the chain link it already had.
    const third = stampProvenance(second, { title: "t", content: "v2", previousHash: second.contentHash });
    expect(third.supersedes).toBe(first.contentHash);
  });

  it("survives a malformed legacy meta string", () => {
    expect(stampProvenance("{not json", { title: "t", content: "c" }).contentHash).toBeTruthy();
  });
});

describe("reading provenance back", () => {
  it("prefers meta and falls back to the row columns", () => {
    const row = {
      revision: 4,
      source: "harvest",
      sourceRef: "sess:1",
      updatedAt: "2026-12-18T09:00:00.000Z",
      meta: {
        contentHash: "abc",
        supersedes: "def",
        provenance: { source: "agent", sourceRef: "sess:2", updatedAt: "2026-12-18T10:00:00.000Z" },
      },
    };
    expect(readProvenance(row)).toEqual({
      version: 4,
      contentHash: "abc",
      supersedes: "def",
      source: "agent",
      sourceRef: "sess:2",
      updatedAt: "2026-12-18T10:00:00.000Z",
    });
    expect(readProvenance({ revision: 0, source: "dashboard", meta: null })).toMatchObject({
      version: 0,
      contentHash: null,
      source: "dashboard",
    });
  });
});
