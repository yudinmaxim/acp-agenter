// Memory effectiveness counters: the pure folding rules.
//
// Recording is fire-and-forget in the hot paths, so the part worth pinning is
// what a counter means: known events only, monotonic totals, daily buckets with
// a rolling window, and no mutation of the state being folded.

import { describe, it, expect } from "vitest";
import {
  applyMemoryEvent,
  emptyMemoryMetrics,
  MEMORY_EVENTS,
  sharePercent,
} from "@/lib/memory/metrics";

describe("folding memory events", () => {
  it("increments the totals and the day bucket", () => {
    const state = applyMemoryEvent(emptyMemoryMetrics(), "searchCalls", 1, "2026-12-18");
    const next = applyMemoryEvent(state, "searchCalls", 2, "2026-12-18");
    expect(next.totals.searchCalls).toBe(3);
    expect(next.byDay["2026-12-18"].searchCalls).toBe(3);
    expect(next.lastAt).toBeTruthy();
  });

  it("ignores unknown events and non-positive amounts", () => {
    const state = applyMemoryEvent(emptyMemoryMetrics(), "searchCalls", 1, "2026-12-18");
    expect(applyMemoryEvent(state, "notAnEvent", 5, "2026-12-18")).toBe(state);
    expect(applyMemoryEvent(state, "searchCalls", 0, "2026-12-18")).toBe(state);
    expect(applyMemoryEvent(state, "searchCalls", -1, "2026-12-18")).toBe(state);
  });

  it("does not mutate the input state", () => {
    const state = applyMemoryEvent(emptyMemoryMetrics(), "writes", 1, "2026-12-18");
    const frozen = JSON.stringify(state);
    applyMemoryEvent(state, "writes", 1, "2026-12-18");
    expect(JSON.stringify(state)).toBe(frozen);
  });

  it("keeps a rolling window of days", () => {
    let state = emptyMemoryMetrics();
    for (const day of ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"]) {
      state = applyMemoryEvent(state, "searchCalls", 1, day, { daysKept: 2 });
    }
    expect(Object.keys(state.byDay)).toEqual(["2026-11-03", "2026-11-04"]);
    // Totals are lifetime, not windowed.
    expect(state.totals.searchCalls).toBe(4);
  });

  it("has a stable event list", () => {
    expect(MEMORY_EVENTS).toContain("mcpSearch");
    expect(new Set(MEMORY_EVENTS).size).toBe(MEMORY_EVENTS.length);
  });
});

describe("shares for the dashboard", () => {
  it("rounds and never divides by zero", () => {
    expect(sharePercent(1, 3)).toBe(33);
    expect(sharePercent(3, 3)).toBe(100);
    expect(sharePercent(5, 0)).toBe(0);
    expect(sharePercent(undefined, 10)).toBe(0);
  });
});
