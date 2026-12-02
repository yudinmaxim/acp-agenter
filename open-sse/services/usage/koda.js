/**
 * Koda (ACP) usage handler.
 *
 * Koda runs on the operator's own Koda Auth account, so there is no DB
 * connection row with a token: the credentials live in the user's config
 * directory, mounted into the container. The CLI's own `/limits` command
 * reads `${baseUrl}/account/limits` with a Bearer token — same call here.
 *
 * The auth response also carries a cached `usage` snapshot; it is used as a
 * fallback when the live endpoint blinks, never as the primary source.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const DEFAULT_AUTH_BASE = "https://auth.kodacode.ru";
const LIMITS_PATH = "/account/limits";

function readCredentials() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  try {
    const raw = fs.readFileSync(path.join(configHome, "koda", "credentials.json"), "utf8");
    return JSON.parse(raw)?.kodaAuth || null;
  } catch {
    return null;
  }
}

function cachedRow(usage) {
  if (!usage || !Number.isFinite(usage.max)) return null;
  const remaining = Number.isFinite(usage.remaining) ? usage.remaining : 0;
  return {
    name: `Koda (${usage.period || "daily"})`,
    modelGroup: "koda",
    used: Math.max(0, usage.max - remaining),
    total: usage.max,
    remaining: Math.max(0, remaining),
    period: usage.period || "daily",
    resetAt: null,
  };
}

function liveRow(group) {
  const total = Number(group?.max_calls) || 0;
  // max_calls: 0 means the group has no allowance to report — not a 0% quota.
  if (total <= 0) return null;
  const used = Number(group?.current_calls) || 0;
  const name = `${group.model_group || "koda"} (${group.period || "limit"})`;
  return {
    name,
    modelGroup: group.model_group || "koda",
    used,
    total,
    remaining: Math.max(0, total - used),
    period: group.period || null,
    resetAt: group.next_refresh || null,
  };
}

export async function getKodaUsage(options = null) {
  const auth = readCredentials();
  if (!auth) return { message: "Koda Auth credentials not found. Run koda /auth first." };

  const baseUrl = String(auth.baseUrl || DEFAULT_AUTH_BASE).replace(/\/+$/, "");
  const proxyUrl = String(process.env.KODA_PROXY || "").trim();
  const proxyOptions = options || (proxyUrl
    ? {
        connectionProxyEnabled: true,
        connectionProxyUrl: proxyUrl,
        connectionNoProxy: "",
        vercelRelayUrl: "",
        strictProxy: false,
      }
    : null);

  try {
    const res = await proxyAwareFetch(`${baseUrl}${LIMITS_PATH}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        Accept: "application/json",
      },
    }, proxyOptions);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const limits = data?.limits || {};
    const groups = [
      ...(Array.isArray(limits.base_usage) ? limits.base_usage : []),
      ...(Array.isArray(limits.paid_usage) ? limits.paid_usage : []),
      ...(Array.isArray(limits.business_usage) ? limits.business_usage : []),
    ];
    const quotas = groups.map(liveRow).filter(Boolean);
    return {
      plan: limits.active_subscription || limits.base_tier || auth.tier || "unknown",
      tier: auth.tier || null,
      blocked: Boolean(limits.blocked),
      quotas,
      // Raw fields for the dedicated quota card in the dashboard.
      koda: {
        plan: limits.active_subscription || limits.base_tier || auth.tier || null,
        tier: auth.tier || null,
        paidTier: limits.paid_tier || null,
        baseSubscriptionEnd: limits.base_sub_end || null,
        nextRefresh: quotas[0]?.resetAt || null,
        blocked: Boolean(limits.blocked),
      },
    };
  } catch (error) {
    const row = cachedRow(auth.usage);
    if (row) {
      return {
        plan: auth.tier || "unknown",
        tier: auth.tier || null,
        quotas: [row],
        koda: { plan: auth.tier || null, tier: auth.tier || null, blocked: false, cached: true },
        message: `Live Koda limits unavailable (${error.message}); showing the saved snapshot.`,
      };
    }
    return { message: `Failed to fetch Koda usage: ${error.message}` };
  }
}
