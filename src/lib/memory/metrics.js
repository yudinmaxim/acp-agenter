/**
 * Memory effectiveness counters.
 *
 * Every interesting memory event (a search, an injection, an MCP tool call, a
 * write) is counted in the `memoryMetrics` kv scope: running totals plus daily
 * buckets, newest 30 days. The point is to answer "is memory earning its
 * keep?" from data instead of impressions — e.g. what share of searches fall
 * back to FTS, how often `[Relevant memory]` is injected, whether agents ever
 * call the MCP tools.
 *
 * Writes are fire-and-forget and serialized through one promise chain: several
 * requests may bump the same counters, and a read-modify-write race would lose
 * increments. Metric failures never affect the memory operation that produced
 * the event.
 */

import { makeKv } from "../db/helpers/kvStore.js";

const kv = makeKv("memoryMetrics");

const STATE_KEY = "state";
const DAYS_KEPT = 30;

/** Only known events are counted, so a typo cannot grow the state unbounded. */
export const MEMORY_EVENTS = Object.freeze([
  // searchMemory
  "searchCalls",
  "searchEmpty",
  "searchLexical",
  "searchSemantic",
  "hybridMerges",
  // pre-prompt [Relevant memory]
  "relevantInjected",
  "relevantCacheHits",
  "relevantFallbacks",
  "relevantSkipped",
  // MCP tools
  "mcpSearch",
  "mcpRemember",
  "mcpDigest",
  "mcpCorrect",
  // writes
  "writes",
  "turnsHarvested",
  "corrections",
]);

const EVENT_SET = new Set(MEMORY_EVENTS);

export function emptyMemoryMetrics() {
  return { totals: {}, byDay: {}, lastAt: null };
}

const increment = (bucket, event, amount) => ({
  ...bucket,
  [event]: (Number(bucket?.[event]) || 0) + amount,
});

/**
 * Fold one event into the state (pure: returns a new state).
 *
 * `day` is the ISO date bucket ("2026-12-18"); when omitted the event only
 * touches the totals, which keeps the pure helper usable without a clock.
 */
export function applyMemoryEvent(state, event, amount = 1, day = null, { daysKept = DAYS_KEPT } = {}) {
  const base = state && typeof state === "object" ? state : emptyMemoryMetrics();
  const value = Number(amount);
  if (!EVENT_SET.has(event) || !Number.isFinite(value) || value <= 0) return base;

  const next = {
    ...base,
    totals: increment(base.totals || {}, event, value),
    byDay: base.byDay && typeof base.byDay === "object" ? { ...base.byDay } : {},
    lastAt: new Date().toISOString(),
  };
  if (day) {
    next.byDay[day] = increment(next.byDay[day] || {}, event, value);
    const days = Object.keys(next.byDay).sort();
    for (const old of days.slice(0, Math.max(0, days.length - daysKept))) {
      delete next.byDay[old];
    }
  }
  return next;
}

/** Percent helper for the dashboard: share of `part` in `total`, rounded. */
export function sharePercent(part, total) {
  const p = Number(part) || 0;
  const t = Number(total) || 0;
  if (!t) return 0;
  return Math.round((p / t) * 100);
}

let queue = Promise.resolve();

/** Count an event. Never awaited by callers, never throws. */
export function recordMemoryEvent(event, amount = 1) {
  if (!EVENT_SET.has(event)) return Promise.resolve();
  queue = queue
    .then(async () => {
      const state = await kv.get(STATE_KEY, emptyMemoryMetrics());
      const day = new Date().toISOString().slice(0, 10);
      await kv.set(STATE_KEY, applyMemoryEvent(state, event, amount, day));
    })
    .catch(() => {});
  return queue;
}

/** Persisted counters, after everything queued so far. */
export async function readMemoryMetrics() {
  await queue;
  const state = await kv.get(STATE_KEY, emptyMemoryMetrics());
  return {
    totals: state.totals || {},
    byDay: state.byDay || {},
    lastAt: state.lastAt || null,
  };
}

export async function resetMemoryMetrics() {
  queue = Promise.resolve();
  await kv.remove(STATE_KEY);
  return emptyMemoryMetrics();
}
