/**
 * Server-side half of the host-runner queue.
 *
 * The MCP plugin (host-runner/plugin.mjs) does the same dance for agents; this
 * module is the dashboard's copy so API routes can submit whitelisted jobs and
 * poll their results without going through an agent session. The daemon stays
 * the only executor — these functions only write request files into `in/` and
 * read what lands in the read-only `out/` mount.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { resolveHostRunnerDirs, HostRunnerConfigError } from "./config";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WAIT_MS = 3_600_000;

export function makeJobId(prefix = "hr_ui") {
  const id = `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
  if (!ID_RE.test(id)) throw new HostRunnerConfigError("generated an invalid job id");
  return id;
}

async function writeJsonAtomic(directory, basename, payload) {
  await fsp.mkdir(directory, { recursive: true });
  const tmp = path.join(directory, `.${basename}.${process.pid}.tmp`);
  await fsp.writeFile(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  await fsp.rename(tmp, path.join(directory, basename));
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HostRunnerConfigError(`expected an integer, got ${JSON.stringify(value)}`);
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * Validate and queue one whitelisted job.
 *
 * @returns {Promise<{id: string, status: string}>} `queued`/`running` when the
 *   caller did not wait for the result, otherwise the daemon's result payload.
 */
export async function submitJob(
  { id, tool, cwd, args = [], timeoutMs, requester = "dashboard" },
  { env = process.env, waitMs = 0, pollMs = 100 } = {},
) {
  const { inDir, outDir } = resolveHostRunnerDirs(env);
  try {
    const stat = await fsp.stat(inDir);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new HostRunnerConfigError(`queue directory ${inDir} is not mounted`);
  }

  const jobId = id || makeJobId();
  if (!ID_RE.test(jobId)) throw new HostRunnerConfigError("invalid job id");
  if (typeof tool !== "string" || !tool.trim()) {
    throw new HostRunnerConfigError("tool is required");
  }
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    throw new HostRunnerConfigError("cwd must be an absolute path");
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new HostRunnerConfigError("args must be an array of strings");
  }

  await writeJsonAtomic(inDir, `${jobId}.request.json`, {
    id: jobId,
    tool: tool.trim(),
    cwd,
    args,
    timeoutMs: clampInt(timeoutMs, 900_000, 1_000, MAX_WAIT_MS),
    requester: String(requester).slice(0, 200),
    submittedAt: new Date().toISOString(),
  });

  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      const raw = await fsp.readFile(path.join(outDir, `${jobId}.json`), "utf8");
      return JSON.parse(raw);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline) {
      return { id: jobId, status: waitMs === 0 ? "queued" : "running" };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function logExists(id, outDir) {
  try {
    await fsp.access(path.join(outDir, `${id}.log`));
    return true;
  } catch {
    return false;
  }
}

/** Same state machine the MCP plugin exposes to agents. */
export async function jobStatus(id, { env = process.env } = {}) {
  if (!ID_RE.test(id)) throw new HostRunnerConfigError("invalid job id");
  const { inDir, outDir } = resolveHostRunnerDirs(env);

  const result = await readJsonFile(path.join(outDir, `${id}.json`));
  if (result) return result;

  const state = await readJsonFile(path.join(outDir, `${id}.state.json`));
  if (state) return { ...state, logAvailable: await logExists(id, outDir) };

  const candidates = [
    [path.join(inDir, ".processing", `${id}.request.json`), "running"],
    [path.join(inDir, ".processing", `${id}.json`), "running"],
    [path.join(inDir, `${id}.request.json`), "queued"],
  ];
  for (const [file, status] of candidates) {
    try {
      await fsp.access(file);
      return { id, status, logAvailable: await logExists(id, outDir) };
    } catch { /* keep looking */ }
  }
  return { id, status: "unknown", logAvailable: await logExists(id, outDir) };
}
