#!/usr/bin/env node

// Postinstall warm-up for the host-runner daemon (best-effort, never fatal):
//   1. `hostrunner-ctl init` — creates ~/.aag-host-runner/{in,out} and seeds
//      tools.json from the bundled template (idempotent, no password needed).
//   2. Installs the systemd --user unit rendered for THIS package location and
//      enables it (start at login/boot). It is deliberately NOT started here —
//      postinstall must stay fast and side-effect-light; the first `acp-agenter`
//      run (or `acp-agenter host-runner setup`) brings it up.
//   3. The whitelist-edit key (`set-password`) stays interactive — it needs the
//      dashboard password, which cannot be collected during npm install.
//
// Everything is skipped silently when the platform or prerequisites are
// missing: Windows, no python3, no systemd --user, or a package without the
// bundled host-runner assets.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, execSync } = require("child_process");

const UNIT_NAME = "aag-host-runner.service";
const UNIT_PLACEHOLDER = "__AAG_HOST_RUNNER_DIR__";

function findHostRunnerDir() {
  const candidates = [
    // npm package layout: <pkg>/host-runner next to cli.js/hooks
    path.join(__dirname, "..", "host-runner"),
    // repo checkout layout: cli/hooks → repo/host-runner
    path.resolve(__dirname, "..", "..", "host-runner"),
  ];
  return candidates.find((dir) =>
    ["daemon.py", "hostrunner-ctl", "tools.json"].every((f) =>
      fs.existsSync(path.join(dir, f)),
    ),
  );
}

function have(cmd) {
  try {
    execSync(`command -v ${cmd}`, { stdio: "ignore", shell: "/bin/sh" });
    return true;
  } catch {
    return false;
  }
}

function systemdUserAvailable() {
  if (process.platform === "win32" || !have("systemctl")) return false;
  try {
    execSync("systemctl --user show-environment", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function renderUnit(hostRunnerDir) {
  const template = fs.readFileSync(
    path.join(hostRunnerDir, "systemd", UNIT_NAME),
    "utf8",
  );
  if (!template.includes(UNIT_PLACEHOLDER)) return null;
  return template.split(UNIT_PLACEHOLDER).join(hostRunnerDir);
}

function installUnit(hostRunnerDir) {
  const unitDst = path.join(
    os.homedir(),
    ".config",
    "systemd",
    "user",
    UNIT_NAME,
  );
  const rendered = renderUnit(hostRunnerDir);
  if (!rendered) return false;
  fs.mkdirSync(path.dirname(unitDst), { recursive: true });
  const tmp = `${unitDst}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, rendered);
  fs.renameSync(tmp, unitDst);
  try {
    execSync("systemctl --user daemon-reload", { stdio: "ignore" });
    execSync(`systemctl --user enable ${UNIT_NAME}`, { stdio: "ignore" });
  } catch {
    // enable is best-effort; the unit file is still in place for manual use.
  }
  return true;
}

function ensureHostRunnerRuntime({ silent = false } = {}) {
  const log = silent ? () => {} : (msg) => console.log(`[acp-agenter] ${msg}`);

  const hostRunnerDir = findHostRunnerDir();
  if (!hostRunnerDir) {
    log("host-runner assets not bundled — skipping daemon bootstrap");
    return { skipped: "no-assets" };
  }
  if (!have("python3")) {
    log("python3 not found — skipping host-runner bootstrap");
    return { skipped: "no-python3" };
  }

  const ctl = path.join(hostRunnerDir, "hostrunner-ctl");
  const init = spawnSync("python3", [ctl, "init"], { stdio: "ignore" });
  if (init.status !== 0) {
    log(`host-runner init failed (status ${init.status}) — continuing anyway`);
    return { skipped: "init-failed" };
  }
  log("host-runner queue ready (~/.aag-host-runner)");

  if (systemdUserAvailable()) {
    if (installUnit(hostRunnerDir)) {
      log(`systemd user unit installed+enabled (${UNIT_NAME}) — start with: systemctl --user start ${UNIT_NAME}`);
    }
  } else {
    log("no systemd --user — run the daemon manually: python3 host-runner/daemon.py");
  }
  return { ok: true };
}

module.exports = { ensureHostRunnerRuntime };
