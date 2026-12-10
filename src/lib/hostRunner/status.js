/**
 * Liveness and provisioning view of the host-runner daemon for the dashboard.
 *
 * Two files in the read-only `out` mount carry everything the container can
 * know: `config.snapshot.json` (what the daemon loaded) and
 * `daemon.state.json` (a heartbeat it rewrites every couple of seconds).
 * A snapshot without a fresh heartbeat means the daemon is dead or predates
 * the heartbeat — report it as stale rather than guessing.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import {
  readHostRunnerSnapshot,
  resolveHostRunnerDirs,
  validateHostRunnerConfig,
  HostRunnerConfigError,
} from "./config";

export const STATE_NAME = "daemon.state.json";
/** Heartbeat is published every ~2s; beyond this the daemon is considered down. */
export const STATE_STALE_MS = 15_000;

async function readJsonFile(file) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** @returns {Promise<object|null>} the daemon heartbeat, or null when absent */
export async function readDaemonState(env = process.env) {
  const { outDir } = resolveHostRunnerDirs(env);
  const parsed = await readJsonFile(path.join(outDir, STATE_NAME));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed
    : null;
}

function ageMs(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Date.now() - t : null;
}

/**
 * @returns {Promise<object>} status payload for GET /api/host-runner/status
 */
export async function getHostRunnerStatus(env = process.env) {
  const { inDir, outDir } = resolveHostRunnerDirs(env);

  const queue = { inDir, outDir, inMounted: false, outMounted: false };
  for (const [key, dir] of [["inMounted", inDir], ["outMounted", outDir]]) {
    try {
      queue[key] = (await fsp.stat(dir)).isDirectory();
    } catch { /* stays false */ }
  }

  let snapshot = null;
  let snapshotError = null;
  try {
    snapshot = await readHostRunnerSnapshot(env);
  } catch (error) {
    snapshotError = error instanceof Error ? error.message : String(error);
  }

  let state = null;
  let stateError = null;
  try {
    state = await readDaemonState(env);
  } catch (error) {
    stateError = error instanceof Error ? error.message : String(error);
  }

  const heartbeatAge = state?.updatedAt ? ageMs(state.updatedAt) : null;
  const daemonRunning =
    state?.status === "running" &&
    heartbeatAge !== null &&
    heartbeatAge <= STATE_STALE_MS;

  let config = null;
  let authConfigured = false;
  if (snapshot) {
    authConfigured = snapshot.authConfigured === true;
    if (snapshot.config !== undefined && snapshot.config !== null) {
      try {
        config = validateHostRunnerConfig(snapshot.config);
      } catch (error) {
        if (!(error instanceof HostRunnerConfigError)) throw error;
        snapshotError = snapshotError || error.message;
      }
    }
  }
  if (state && typeof state.authConfigured === "boolean") {
    authConfigured = state.authConfigured;
  }

  const tools =
    config?.tools && typeof config.tools === "object"
      ? Object.keys(config.tools).sort()
      : Array.isArray(state?.tools)
        ? [...state.tools].sort()
        : [];

  return {
    queue,
    daemon: {
      // "running" needs a fresh heartbeat; a stale file means the daemon died
      // (or is an old build that never wrote one) — either way it is not
      // processing jobs right now.
      running: daemonRunning,
      stateKnown: state !== null,
      heartbeatAgeMs: heartbeatAge,
      stale: state !== null && !daemonRunning,
      pid: typeof state?.pid === "number" ? state.pid : null,
      startedAt: typeof state?.startedAt === "string" ? state.startedAt : null,
      updatedAt: typeof state?.updatedAt === "string" ? state.updatedAt : null,
      uptimeSec: typeof state?.uptimeSec === "number" ? state.uptimeSec : null,
      status: typeof state?.status === "string" ? state.status : null,
    },
    snapshot: snapshot
      ? {
          publishedAt:
            typeof snapshot.publishedAt === "string"
              ? snapshot.publishedAt
              : null,
          configPath:
            typeof snapshot.configPath === "string" ? snapshot.configPath : null,
          authConfigured,
        }
      : null,
    tools,
    config: config
      ? {
          allowedRoots: config.allowedRoots,
          tools,
          maxConcurrent: config.maxConcurrent ?? null,
          maxPending: config.maxPending ?? null,
        }
      : null,
    authConfigured,
    writable: authConfigured,
    errors: {
      snapshot: snapshotError,
      state: stateError,
    },
  };
}
