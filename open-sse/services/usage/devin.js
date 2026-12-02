/**
 * Devin (ACP) quota reader.
 *
 * Devin CLI holds its API key in ~/.local/share/devin/credentials.toml. The
 * same Connect-RPC call the desktop usage meter makes returns percent-based
 * daily/weekly quotas and their Unix reset times; the absolute quota size is
 * not published by Devin.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const FALLBACK_VERSION = "3000.11.205";
const DEFAULT_SERVER = "https://server.codeium.com";

function credentials() {
  const file = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "devin", "credentials.toml");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  const get = (key) => text.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m"))?.[1] || null;
  const apiKey = get("windsurf_api_key");
  const server = String(get("api_server_url") || DEFAULT_SERVER).replace(/\/+$/, "");
  return apiKey ? { apiKey, server } : null;
}

function clientVersion() {
  const bin = process.env.CLI_DEVIN_BIN || "/home/node/.local/share/devin/cli/_versions/current/bin/devin";
  try {
    const out = execFileSync(bin, ["version"], { encoding: "utf8", timeout: 5000 });
    return out.match(/\b(\d+(?:\.\d+)+)\b/)?.[1] || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

function windowRow(name, remainingPercent, resetUnix) {
  let remaining = Number(remainingPercent);
  // protobuf JSON omits a zero field: a used-up window arrives as reset time alone.
  if (!Number.isFinite(remaining)) remaining = resetUnix ? 0 : NaN;
  if (!Number.isFinite(remaining)) return null;
  remaining = Math.max(0, Math.min(100, remaining));
  return {
    name: name === "daily" ? "Daily" : "Weekly",
    modelGroup: name,
    used: Math.round((100 - remaining) * 100) / 100,
    total: 100,
    remaining,
    period: name,
    resetAt: resetUnix ? new Date(Number(resetUnix) * 1000).toISOString() : null,
  };
}

export async function getDevinUsage(options = null) {
  const auth = credentials();
  if (!auth) return { message: "Devin credentials not found. Run `devin auth login` first." };
  const version = clientVersion();
  const body = JSON.stringify({
    metadata: { apiKey: auth.apiKey, ideName: "devin", ideVersion: version, extensionVersion: version, locale: "en" },
  });
  try {
    const res = await proxyAwareFetch(`${auth.server}${USER_STATUS_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
      body,
    }, options);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const status = data?.userStatus?.planStatus || {};
    const info = data?.planInfo || status.planInfo || {};
    const quotas = [
      windowRow("daily", status.dailyQuotaRemainingPercent, status.dailyQuotaResetAtUnix),
      windowRow("weekly", status.weeklyQuotaRemainingPercent, status.weeklyQuotaResetAtUnix),
    ].filter(Boolean);
    if (!quotas.length) return { message: "Devin did not report daily/weekly quotas for this account." };
    const plan = info.planName || status.planName || "unknown";
    return {
      plan,
      quotas,
      devin: {
        plan,
        tier: info.billingStrategy || null,
        nextRefresh: quotas[0].resetAt,
        availablePromptCredits: status.availablePromptCredits ?? null,
      },
    };
  } catch (error) {
    return { message: `Failed to fetch Devin usage: ${error.message}` };
  }
}
