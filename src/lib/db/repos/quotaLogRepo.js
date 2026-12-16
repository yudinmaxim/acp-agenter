/**
 * Durable quota log for the header chips.
 *
 * Stored in the generic `kv` table rather than a dedicated table: the log is a
 * rolling window of JSON entries with no query needs of its own, so a schema
 * migration would buy nothing. The pure merge/cap rules live in
 * `shared/utils/quotaLog.js`; this module only reads and writes them.
 */

import { makeKv } from "../helpers/kvStore.js";
import { mergeQuotaLog } from "@/shared/utils/quotaLog";

const kv = makeKv("quotaLog");

/** Rolling window sizes: big enough for weeks of changes, small enough to keep the DB tidy. */
export const QUOTA_LOG_LIMITS = Object.freeze({
  readingsLimit: 1000,
  alertsLimit: 200,
});

/** @returns {Promise<{readings: Array<object>, alerts: Array<object>}>} newest first */
export async function getQuotaLog() {
  const [readings, alerts] = await Promise.all([
    kv.get("readings", []),
    kv.get("alerts", []),
  ]);
  return {
    readings: Array.isArray(readings) ? readings : [],
    alerts: Array.isArray(alerts) ? alerts : [],
  };
}

/** Append validated entries and return the capped log. */
export async function appendQuotaLog(incoming) {
  const existing = await getQuotaLog();
  const merged = mergeQuotaLog(existing, incoming, QUOTA_LOG_LIMITS);
  await kv.setMany(merged);
  return merged;
}

export async function clearQuotaLog() {
  await kv.clear();
  return { readings: [], alerts: [] };
}
