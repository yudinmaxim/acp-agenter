// Memory taxonomy — scopes, kinds and the decision-card content builder.

import { describe, it, expect } from "vitest";
import {
  MEMORY_SCOPES,
  PROJECT_MEMORY_KINDS,
  THREAD_MEMORY_KINDS,
  ALL_MEMORY_KINDS,
  DECISION_STATUSES,
  isMemoryScope,
  isProjectMemoryKind,
  isThreadMemoryKind,
  isMemoryKind,
  isAllowedKindForScope,
  buildDecisionContent,
} from "../../src/shared/constants/memory.js";

describe("memory taxonomy", () => {
  it("project kinds cover facts, decisions, structure and pitfalls", () => {
    expect(PROJECT_MEMORY_KINDS).toEqual(
      expect.arrayContaining(["note", "fact", "decision", "gotcha", "todo", "structure"]),
    );
    expect(PROJECT_MEMORY_KINDS).not.toContain("turn");
  });

  it("turn is internal to the thread scope", () => {
    expect(THREAD_MEMORY_KINDS).toContain("turn");
    expect(isThreadMemoryKind("turn")).toBe(true);
    expect(isProjectMemoryKind("turn")).toBe(false);
    expect(isAllowedKindForScope("project", "turn")).toBe(false);
    expect(isAllowedKindForScope("thread", "turn")).toBe(true);
  });

  it("scope/kind validation rejects unknown values", () => {
    expect(MEMORY_SCOPES).toEqual(["project", "thread"]);
    expect(isMemoryScope("project")).toBe(true);
    expect(isMemoryScope("global")).toBe(false);
    expect(isMemoryKind("decision")).toBe(true);
    expect(isMemoryKind("command")).toBe(false);
    expect(ALL_MEMORY_KINDS).toContain("turn");
    expect(isAllowedKindForScope("thread", "decision")).toBe(false);
  });

  it("decision statuses describe the lifecycle, not the record status", () => {
    expect(DECISION_STATUSES).toEqual(["proposed", "accepted", "rejected", "superseded"]);
  });

  it("buildDecisionContent assembles Markdown in a stable order", () => {
    const text = buildDecisionContent({
      content: "Which store?",
      context: "Several sessions need shared memory",
      chosen: "SQLite",
      rationale: "FTS + transactions",
      consequences: "Embeddings will live outside the DB",
    });
    expect(text).toBe(
      [
        "Which store?",
        "Context: Several sessions need shared memory",
        "Chosen: SQLite",
        "Why: FTS + transactions",
        "Consequences: Embeddings will live outside the DB",
      ].join("\n\n"),
    );
  });

  it("buildDecisionContent ignores empty fields", () => {
    expect(buildDecisionContent({ chosen: "A", rationale: "  " })).toBe("Chosen: A");
    expect(buildDecisionContent({})).toBe("");
  });
});
