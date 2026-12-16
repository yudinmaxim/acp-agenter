/**
 * Quota log and danger detection for the header chips.
 *
 * The header already fetches every provider's limits once a minute; this module
 * turns those readings into a small, durable log and into alerts when a limit
 * is consumed fast or is nearly gone. Everything here is pure so the rules can
 * be tested without a browser, a store or a database:
 *
 *   - `diffQuotaReadings` compares two polls and produces alerts;
 *   - `alertAllowed` suppresses repeats of the same alert;
 *   - `mergeQuotaLog` keeps the persisted log bounded, newest first;
 *   - `normalizeQuotaLogPayload` validates what the browser sends to the API.
 */

import { QUOTA_HEADER_CONFIG } from "@/shared/constants/config";

/** How many entries one POST may carry. The poll produces at most one per chip. */
export const MAX_READINGS_PER_POST = 100;
export const MAX_ALERTS_PER_POST = 50;

const clampPercent = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
};

const finitePercent = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
};

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

const isoTime = (value) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
};

/**
 * One header chip as a log entry.
 *
 * The chip id already carries the connection and the scale
 * (`<connectionId>:<quota label>`), so it is the identity used to compare two
 * polls of the same allowance.
 */
export function quotaReadingFromChip(chip, at = new Date().toISOString()) {
  return {
    at: isoTime(at),
    id: String(chip?.id || ""),
    provider: String(chip?.provider || ""),
    account: String(chip?.account || ""),
    scale: String(chip?.quota?.label || ""),
    spent: clampPercent(chip?.quota?.spent),
    remaining: clampPercent(chip?.quota?.remaining),
    resetAt: chip?.quota?.resetAt ? String(chip.quota.resetAt).slice(0, 80) : null,
  };
}

/** Human label of a reading or alert: provider · account · scale. */
export function quotaEntryLabel(entry) {
  return [entry?.provider, entry?.account, entry?.scale].filter(Boolean).join(" · ");
}

/**
 * Turn a reading into an alert, with the numbers that caused it.
 *
 * `from` is the previous remaining percentage, `to` what it is now. A `null`
 * `from` means the chip was seen for the first time (or a new quota window
 * started), so there is no consumption to measure yet.
 */
export function makeQuotaAlert(kind, reading, { from = null } = {}) {
  return {
    at: reading?.at || new Date().toISOString(),
    id: String(reading?.id || ""),
    provider: String(reading?.provider || ""),
    account: String(reading?.account || ""),
    scale: String(reading?.scale || ""),
    kind,
    from,
    to: clampPercent(reading?.remaining),
  };
}

/** The message shown in the toast and in the log card. */
export function formatQuotaAlert(alert) {
  const label = quotaEntryLabel(alert);
  if (alert?.kind === "low") {
    const was = alert.from == null ? "" : ` (было ${alert.from}%)`;
    return `Лимит почти исчерпан: ${label} — осталось ${alert.to}%${was}`;
  }
  const delta = alert?.from == null ? "" : ` (−${Math.max(0, alert.from - alert.to)} п.п.)`;
  return `Лимит быстро расходуется: ${label} — ${alert.from ?? "?"}% → ${alert.to}%${delta}`;
}

/**
 * Compare the previous poll with the current one and produce danger alerts.
 *
 * Rules:
 *   - a drop of `dropPct` points or more between two polls is fast
 *     consumption (`drop`);
 *   - crossing down through `lowPct` is critical (`low`), reported once at the
 *     crossing rather than on every poll while it stays low;
 *   - a changed `resetAt` means a new window: the difference is not
 *     consumption, so only the low check applies.
 *
 * @param {Array<object>} previous readings, any order
 * @param {Array<object>} current readings of this poll
 * @param {{dropPct?:number, lowPct?:number}} [options]
 */
export function diffQuotaReadings(previous, current, options = {}) {
  const dropPct = Number.isFinite(options.dropPct) ? options.dropPct : QUOTA_HEADER_CONFIG.alertDropPct;
  const lowPct = Number.isFinite(options.lowPct) ? options.lowPct : QUOTA_HEADER_CONFIG.alertLowPct;

  // Newest first in the log, so the first entry per id is the latest reading.
  const prevById = new Map();
  for (const entry of previous || []) {
    if (entry?.id && !prevById.has(entry.id)) prevById.set(entry.id, entry);
  }

  const alerts = [];
  for (const cur of current || []) {
    if (!cur?.id) continue;
    const prev = prevById.get(cur.id);
    const newWindow = Boolean(prev?.resetAt && cur.resetAt && prev.resetAt !== cur.resetAt);
    if (!prev || newWindow) {
      if (cur.remaining <= lowPct) alerts.push(makeQuotaAlert("low", cur));
      continue;
    }
    const drop = prev.remaining - cur.remaining;
    if (drop >= dropPct) {
      alerts.push(makeQuotaAlert("drop", cur, { from: prev.remaining }));
    } else if (cur.remaining <= lowPct && prev.remaining > lowPct) {
      alerts.push(makeQuotaAlert("low", cur, { from: prev.remaining }));
    }
  }
  return alerts;
}

/**
 * Whether an alert may be shown, given the ones already shown recently.
 *
 * One alert per chip id and kind per cooldown: a quota that keeps draining by
 * a threshold every minute is one situation, not a reason for a toast every
 * minute. Drop and low have separate budgets, because they say different
 * things about the same chip.
 */
export function alertAllowed(alert, recentAlerts, now = Date.now(), cooldownMs = QUOTA_HEADER_CONFIG.alertCooldownMs) {
  if (!alert?.id) return false;
  const key = `${alert.id}:${alert.kind}`;
  return !(recentAlerts || []).some((entry) => {
    if (`${entry?.id}:${entry?.kind}` !== key) return false;
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && now - at < cooldownMs;
  });
}

/**
 * Merge a batch into the persisted log, newest first, capped.
 *
 * Both lists are appended, sorted by timestamp and truncated: the log is a
 * rolling window, not a ledger. Ties keep incoming entries first because the
 * sort is stable and they are prepended.
 */
export function mergeQuotaLog(existing, incoming, { readingsLimit = 1000, alertsLimit = 200 } = {}) {
  const merge = (oldList, newList, limit) =>
    [...(newList || []), ...(oldList || [])]
      .filter((entry) => entry && typeof entry === "object")
      .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
      .slice(0, Math.max(0, limit));
  return {
    readings: merge(existing?.readings, incoming?.readings, readingsLimit),
    alerts: merge(existing?.alerts, incoming?.alerts, alertsLimit),
  };
}

/** Latest reading per chip id. The log is newest first, so the first wins. */
export function latestQuotaReadings(readings) {
  const out = new Map();
  for (const entry of readings || []) {
    if (!entry?.id || out.has(entry.id)) continue;
    out.set(entry.id, entry);
  }
  return out;
}

/**
 * Readings that say something new, so the log records changes rather than the
 * same number every minute.
 */
export function changedQuotaReadings(previous, current) {
  const prevById = previous instanceof Map ? previous : latestQuotaReadings(previous);
  return (current || []).filter((entry) => {
    const prev = prevById.get(entry.id);
    if (!prev) return true;
    return (
      prev.spent !== entry.spent ||
      prev.remaining !== entry.remaining ||
      (prev.resetAt || null) !== (entry.resetAt || null)
    );
  });
}

/**
 * Validate and bound what the browser posts to `/api/quota/log`.
 *
 * Returns `null` when nothing usable is left, so the route can answer 400
 * instead of writing junk into the database.
 */
export function normalizeQuotaLogPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;

  const readings = [];
  for (const raw of (Array.isArray(body.readings) ? body.readings : []).slice(0, MAX_READINGS_PER_POST)) {
    const id = text(raw?.id, 200);
    const spent = finitePercent(raw?.spent);
    const remaining = finitePercent(raw?.remaining);
    if (!id || spent === null || remaining === null) continue;
    readings.push({
      at: isoTime(raw?.at),
      id,
      provider: text(raw?.provider, 80),
      account: text(raw?.account, 120),
      scale: text(raw?.scale, 120),
      spent,
      remaining,
      resetAt: raw?.resetAt ? text(raw.resetAt, 80) : null,
    });
  }

  const alerts = [];
  for (const raw of (Array.isArray(body.alerts) ? body.alerts : []).slice(0, MAX_ALERTS_PER_POST)) {
    const id = text(raw?.id, 200);
    const kind = raw?.kind === "low" ? "low" : raw?.kind === "drop" ? "drop" : null;
    const to = finitePercent(raw?.to);
    if (!id || !kind || to === null) continue;
    alerts.push({
      at: isoTime(raw?.at),
      id,
      provider: text(raw?.provider, 80),
      account: text(raw?.account, 120),
      scale: text(raw?.scale, 120),
      kind,
      from: finitePercent(raw?.from),
      to,
    });
  }

  if (!readings.length && !alerts.length) return null;
  return { readings, alerts };
}
