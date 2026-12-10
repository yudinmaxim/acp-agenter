// Dashboard-side host-runner helpers: the daemon heartbeat/status view and
// the server-side queue client used by /api/host-runner/* routes.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getHostRunnerStatus, readDaemonState } from "../../src/lib/hostRunner/status";
import { submitJob, jobStatus, makeJobId } from "../../src/lib/hostRunner/jobs";

let root;
let env;
let inDir;
let outDir;

const SNAPSHOT = {
  kind: "config_snapshot",
  publishedAt: new Date().toISOString(),
  configPath: "/home/x/.aag-host-runner/tools.json",
  authConfigured: true,
  salt: "abc",
  config: {
    allowedRoots: ["/home/x/Projects"],
    tools: { php_lint: { argv: ["php", "-l"] } },
    maxConcurrent: 1,
  },
};

function writeJson(dir, name, payload) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(payload));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aag-hr-status-"));
  inDir = path.join(root, "in");
  outDir = path.join(root, "out");
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  env = {
    ...process.env,
    HOST_RUNNER_IN_DIR: inDir,
    HOST_RUNNER_OUT_DIR: outDir,
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("getHostRunnerStatus", () => {
  it("reports an empty queue with no daemon", async () => {
    const status = await getHostRunnerStatus(env);
    expect(status.queue.inMounted).toBe(true);
    expect(status.queue.outMounted).toBe(true);
    expect(status.daemon.running).toBe(false);
    expect(status.daemon.stateKnown).toBe(false);
    expect(status.snapshot).toBeNull();
    expect(status.config).toBeNull();
    expect(status.authConfigured).toBe(false);
  });

  it("marks a fresh heartbeat as running", async () => {
    writeJson(outDir, "daemon.state.json", {
      kind: "daemon_state",
      status: "running",
      pid: 1234,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      uptimeSec: 12.5,
      authConfigured: true,
      tools: ["php_lint"],
    });
    const status = await getHostRunnerStatus(env);
    expect(status.daemon.running).toBe(true);
    expect(status.daemon.pid).toBe(1234);
    expect(status.daemon.uptimeSec).toBe(12.5);
    expect(status.authConfigured).toBe(true);
    expect(status.tools).toEqual(["php_lint"]);
  });

  it("marks a stale heartbeat as not running", async () => {
    const old = new Date(Date.now() - 60_000).toISOString();
    writeJson(outDir, "daemon.state.json", {
      kind: "daemon_state",
      status: "running",
      updatedAt: old,
      tools: [],
    });
    const status = await getHostRunnerStatus(env);
    expect(status.daemon.running).toBe(false);
    expect(status.daemon.stale).toBe(true);
    expect(status.daemon.heartbeatAgeMs).toBeGreaterThan(50_000);
  });

  it("combines snapshot config with daemon state", async () => {
    writeJson(outDir, "config.snapshot.json", SNAPSHOT);
    writeJson(outDir, "daemon.state.json", {
      kind: "daemon_state",
      status: "running",
      updatedAt: new Date().toISOString(),
      authConfigured: true,
      tools: ["php_lint", "daemon_ctl"],
    });
    const status = await getHostRunnerStatus(env);
    expect(status.snapshot.configPath).toBe("/home/x/.aag-host-runner/tools.json");
    expect(status.config.allowedRoots).toEqual(["/home/x/Projects"]);
    // tools come from the validated snapshot config
    expect(status.config.tools).toEqual(["php_lint"]);
    expect(status.writable).toBe(true);
  });
});

describe("submitJob / jobStatus", () => {
  it("queues a request the daemon would claim", async () => {
    const job = await submitJob(
      { tool: "php_lint", cwd: "/home/x/Projects", args: ["a.php"] },
      { env, waitMs: 0 },
    );
    expect(job.status).toBe("queued");
    const files = fs.readdirSync(inDir);
    expect(files).toContain(`${job.id}.request.json`);
    const request = JSON.parse(
      fs.readFileSync(path.join(inDir, `${job.id}.request.json`), "utf8"),
    );
    expect(request.tool).toBe("php_lint");
    expect(request.args).toEqual(["a.php"]);
    expect(request.requester).toBe("dashboard");
  });

  it("rejects bad input before touching the queue", async () => {
    await expect(
      submitJob({ tool: "php_lint", cwd: "relative/path" }, { env, waitMs: 0 }),
    ).rejects.toThrow(/absolute path/);
    await expect(
      submitJob({ tool: "php_lint", cwd: "/x", args: ["a\0b"] }, { env, waitMs: 0 }),
    ).rejects.toThrow(/array of strings/);
    expect(fs.readdirSync(inDir)).toEqual([]);
  });

  it("tracks queued → running → ok through the out mount", async () => {
    const id = makeJobId();
    await submitJob({ id, tool: "t", cwd: "/x" }, { env, waitMs: 0 });

    expect((await jobStatus(id, { env })).status).toBe("queued");

    // daemon claims it
    fs.mkdirSync(path.join(inDir, ".processing"), { recursive: true });
    fs.renameSync(
      path.join(inDir, `${id}.request.json`),
      path.join(inDir, ".processing", `${id}.request.json`),
    );
    expect((await jobStatus(id, { env })).status).toBe("running");

    writeJson(outDir, `${id}.state.json`, { id, status: "running" });
    expect((await jobStatus(id, { env })).status).toBe("running");

    writeJson(outDir, `${id}.json`, {
      id,
      status: "ok",
      exitCode: 0,
      stdoutTail: "done",
    });
    fs.rmSync(path.join(outDir, `${id}.state.json`));
    const done = await jobStatus(id, { env });
    expect(done.status).toBe("ok");
    expect(done.stdoutTail).toBe("done");
  });

  it("reports unknown for a job that never existed", async () => {
    expect((await jobStatus("hr_nope", { env })).status).toBe("unknown");
  });
});
