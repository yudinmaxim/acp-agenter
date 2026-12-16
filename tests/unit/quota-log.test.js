// Quota log: what counts as dangerous consumption and how the log is kept.
//
// The header chips already know how to pick a number to show; this pins the
// rules around that number: a poll-to-poll drop is fast consumption, crossing
// the low threshold is critical once (not every minute), a new window is not a
// drop, and the persisted log stays bounded and newest-first.

import { describe, it, expect } from "vitest";
import {
  alertAllowed,
  changedQuotaReadings,
  diffQuotaReadings,
  formatQuotaAlert,
  latestQuotaReadings,
  mergeQuotaLog,
  normalizeQuotaLogPayload,
  quotaReadingFromChip,
} from "@/shared/utils/quotaLog";
import { QUOTA_HEADER_CONFIG } from "@/shared/constants/config";

const reading = (id, remaining, extra = {}) => ({
  at: "2026-12-16T10:00:00.000Z",
  id,
  provider: "codex",
  account: "main",
  scale: "session",
  spent: 100 - remaining,
  remaining,
  resetAt: "2026-12-17T00:00:00.000Z",
  ...extra,
});

describe("a chip as a log entry", () => {
  it("keeps identity, label and clamped percentages", () => {
    const entry = quotaReadingFromChip(
      {
        id: "conn-1:session",
        provider: "codex",
        account: "main",
        quota: { label: "session", spent: 140, remaining: -5, resetAt: "2026-12-17T00:00:00.000Z" },
      },
      "2026-12-16T10:00:00.000Z"
    );
    expect(entry).toMatchObject({
      at: "2026-12-16T10:00:00.000Z",
      id: "conn-1:session",
      provider: "codex",
      account: "main",
      scale: "session",
      spent: 100,
      remaining: 0,
    });
  });
});

describe("danger detection between two polls", () => {
  it("flags a drop of at least the threshold", () => {
    const alerts = diffQuotaReadings([reading("a", 80)], [reading("a", 55)]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: "a", kind: "drop", from: 80, to: 55 });
    expect(formatQuotaAlert(alerts[0])).toContain("80% → 55%");
  });

  it("stays quiet below the threshold and when the number grows", () => {
    expect(diffQuotaReadings([reading("a", 80)], [reading("a", 61)])).toEqual([]);
    expect(diffQuotaReadings([reading("a", 40)], [reading("a", 70)])).toEqual([]);
  });

  it("flags crossing into the critical zone once, not on every poll", () => {
    const crossing = diffQuotaReadings([reading("a", 15)], [reading("a", 8)]);
    expect(crossing).toHaveLength(1);
    expect(crossing[0]).toMatchObject({ kind: "low", from: 15, to: 8 });
    // Still low, no new crossing.
    expect(diffQuotaReadings([reading("a", 8)], [reading("a", 6)])).toEqual([]);
  });

  it("does not treat a new quota window as consumption", () => {
    const alerts = diffQuotaReadings(
      [reading("a", 90, { resetAt: "2026-12-16T10:00:00.000Z" })],
      [reading("a", 5, { resetAt: "2026-12-17T10:00:00.000Z" })]
    );
    // A changed window can still be genuinely low, but the 85-point "drop" is
    // not reported as consumption.
    expect(alerts.map((a) => a.kind)).toEqual(["low"]);
  });

  it("reports a first sighting that is already critical", () => {
    const alerts = diffQuotaReadings([], [reading("a", 4)]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "low", from: null, to: 4 });
  });
});

describe("alert cooldown", () => {
  it("suppresses the same chip and kind within the cooldown", () => {
    const now = Date.parse("2026-12-16T10:10:00.000Z");
    const alert = { id: "a", kind: "drop", at: "2026-12-16T10:10:00.000Z" };
    const recent = [{ id: "a", kind: "drop", at: "2026-12-16T10:00:00.000Z" }];
    expect(alertAllowed(alert, recent, now)).toBe(false);
    // A different kind has its own budget.
    expect(alertAllowed({ ...alert, kind: "low" }, recent, now)).toBe(true);
    // After the cooldown it is allowed again.
    expect(alertAllowed(alert, recent, now + QUOTA_HEADER_CONFIG.alertCooldownMs)).toBe(true);
  });
});

describe("keeping the log bounded", () => {
  it("merges newest first and caps both lists", () => {
    const merged = mergeQuotaLog(
      {
        readings: [reading("old", 90, { at: "2026-12-16T09:00:00.000Z" })],
        alerts: [],
      },
      {
        readings: [
          reading("new", 50, { at: "2026-12-16T11:00:00.000Z" }),
          reading("mid", 70, { at: "2026-12-16T10:30:00.000Z" }),
        ],
        alerts: [{ at: "2026-12-16T11:00:00.000Z", id: "new", kind: "drop" }],
      },
      { readingsLimit: 2, alertsLimit: 1 }
    );
    expect(merged.readings.map((r) => r.id)).toEqual(["new", "mid"]);
    expect(merged.alerts).toHaveLength(1);
  });

  it("keeps the latest reading per chip and only reports changes", () => {
    const log = [
      reading("a", 50, { at: "2026-12-16T11:00:00.000Z" }),
      reading("a", 70, { at: "2026-12-16T10:00:00.000Z" }),
      reading("b", 90, { at: "2026-12-16T10:00:00.000Z" }),
    ];
    const latest = latestQuotaReadings(log);
    expect(latest.get("a").remaining).toBe(50);

    expect(changedQuotaReadings(latest, [reading("a", 50), reading("b", 89)])).toEqual([
      expect.objectContaining({ id: "b", remaining: 89 }),
    ]);
  });
});

describe("validating what the browser posts", () => {
  it("drops malformed entries and clamps percentages", () => {
    const payload = normalizeQuotaLogPayload({
      readings: [
        { id: "a", spent: 140, remaining: -5, at: "2026-12-16T10:00:00.000Z" },
        { spent: 10, remaining: 90 },
        { id: "b", spent: "nope", remaining: 50 },
      ],
      alerts: [
        { id: "a", kind: "drop", to: 40, from: 80 },
        { id: "a", kind: "explode", to: 10 },
        null,
      ],
    });
    expect(payload.readings).toEqual([
      expect.objectContaining({ id: "a", spent: 100, remaining: 0 }),
    ]);
    expect(payload.alerts).toEqual([expect.objectContaining({ id: "a", kind: "drop", from: 80, to: 40 })]);
  });

  it("rejects a body with nothing usable", () => {
    expect(normalizeQuotaLogPayload(null)).toBeNull();
    expect(normalizeQuotaLogPayload({ readings: [], alerts: [] })).toBeNull();
    expect(normalizeQuotaLogPayload({ readings: [{}], alerts: [{ id: "a" }] })).toBeNull();
  });
});
