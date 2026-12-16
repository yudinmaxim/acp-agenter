// Host Godot CLI wrapper: the container has no Godot, so agents reach the
// host's editor/export templates through whitelisted hostrunner tools. The
// wrapper must validate argv itself (the daemon argPattern is a second gate)
// and fail closed outside a Godot project.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateHostRunnerConfig } from "../../src/lib/hostRunner/config.js";

const WRAPPER = fileURLToPath(new URL("../../host-runner/godot-cli.sh", import.meta.url));
const TEMPLATE = fileURLToPath(new URL("../../host-runner/tools.json", import.meta.url));
const DAEMON = fileURLToPath(new URL("../../host-runner/daemon.py", import.meta.url));
const TOOLS_DIR = path.dirname(TEMPLATE);

let root;
let project;
let fakeGodot;
let argsFile;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aag-godot-cli-"));
  project = path.join(root, "game");
  fs.mkdirSync(path.join(project, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(project, "project.godot"), "config_version=5\n");
  fs.writeFileSync(path.join(project, "scripts", "player.gd"), "extends Node\n");
  fakeGodot = path.join(root, "godot");
  argsFile = path.join(root, "args.txt");
  fs.writeFileSync(
    fakeGodot,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '4.5.stable.fake\\n'\n`
  );
  fs.chmodSync(fakeGodot, 0o755);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function run(args, { cwd = project, env = {} } = {}) {
  return spawnSync(WRAPPER, args, {
    cwd,
    env: { ...process.env, PWD: cwd, GODOT_BIN: fakeGodot, ...env },
    encoding: "utf8",
  });
}

function recorded() {
  return fs.readFileSync(argsFile, "utf8").trim().split("\n");
}

describe("host Godot tools", () => {
  it("registers godot_* tools in the whitelist template", () => {
    const config = JSON.parse(fs.readFileSync(TEMPLATE, "utf8"));
    for (const name of [
      "godot_version",
      "godot_check",
      "godot_import",
      "godot_run",
      "godot_export",
    ]) {
      expect(config.tools[name], name).toBeTruthy();
      expect(config.tools[name].argv[0]).toBe(path.join(TOOLS_DIR, "godot-cli.sh"));
      expect(fs.existsSync(config.tools[name].argv[0])).toBe(true);
    }
    expect(config.tools.godot_version.allowArgs).toBe(false);
    expect(config.tools.godot_import.allowArgs).toBe(false);
    expect(config.envAllowlist).toContain("GODOT_BIN");

    const check = new RegExp(config.tools.godot_check.argPattern);
    expect(check.test("res://scripts/player.gd")).toBe(true);
    expect(check.test("res://../secret.gd")).toBe(false);
    expect(check.test("/etc/passwd")).toBe(false);

    const frames = new RegExp(config.tools.godot_run.argPattern);
    expect(frames.test("300")).toBe(true);
    expect(frames.test("abc")).toBe(false);

    const exportAr = new RegExp(config.tools.godot_export.argPattern);
    expect(exportAr.test("Linux/X11")).toBe(true);
    expect(exportAr.test("build/game.x86_64")).toBe(true);
    expect(exportAr.test("../escape")).toBe(false);
    expect(exportAr.test("/tmp/game")).toBe(false);
  });

  it("reports the host Godot version", () => {
    const r = run(["version"], { cwd: root });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("4.5.stable.fake");
    expect(recorded()).toEqual(["--version"]);
  });

  it("checks a res:// GDScript with --check-only", () => {
    const r = run(["check", "res://scripts/player.gd"]);
    expect(r.status).toBe(0);
    expect(recorded()).toEqual([
      "--headless",
      "--path",
      project,
      "--check-only",
      "--script",
      "res://scripts/player.gd",
    ]);
  });

  it("imports assets with --import", () => {
    const r = run(["import"]);
    expect(r.status).toBe(0);
    expect(recorded()).toEqual(["--headless", "--path", project, "--import"]);
  });

  it("runs headless for the requested frame count (default 120)", () => {
    expect(run(["run"]).status).toBe(0);
    expect(recorded()).toEqual(["--headless", "--path", project, "--quit-after", "120"]);
    expect(run(["run", "300"]).status).toBe(0);
    expect(recorded()).toEqual(["--headless", "--path", project, "--quit-after", "300"]);
  });

  it("exports with a configured preset and relative output", () => {
    fs.writeFileSync(path.join(project, "export_presets.cfg"), 'name="Linux/X11"\n');
    fs.mkdirSync(path.join(project, "build"));
    const r = run(["export", "Linux/X11", "build/game.x86_64"]);
    expect(r.status).toBe(0);
    expect(recorded()).toEqual([
      "--headless",
      "--path",
      project,
      "--export-release",
      "Linux/X11",
      path.join(project, "build/game.x86_64"),
    ]);
  });

  it("fails closed on traversal, missing scripts, bad frames and extra args", () => {
    expect(run(["check", "res://../secret.gd"]).status).toBe(2);
    expect(run(["check", "res://scripts/missing.gd"]).status).toBe(2);
    expect(run(["run", "abc"]).status).toBe(2);
    expect(run(["run", "0"]).status).toBe(2);
    expect(run(["import", "extra"]).status).toBe(2);
    expect(run(["version", "extra"]).status).toBe(2);
    expect(run(["bogus"]).status).toBe(2);
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("requires cwd to be a Godot project", () => {
    const r = run(["check", "res://scripts/player.gd"], { cwd: root });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("project.godot");
  });

  it("validates export output and preset", () => {
    fs.writeFileSync(path.join(project, "export_presets.cfg"), 'name="Linux/X11"\n');

    const abs = run(["export", "Linux/X11", "/tmp/game"]);
    expect(abs.status).toBe(2);
    expect(abs.stderr).toContain("relative path");

    const noPreset = run(["export", "Windows", "build/game.exe"]);
    expect(noPreset.status).toBe(2);
    expect(noPreset.stderr).toContain("preset not found");

    const noDir = run(["export", "Linux/X11", "dist/game.x86_64"]);
    expect(noDir.status).toBe(2);
    expect(noDir.stderr).toContain("output directory");
  });

  it("reports a missing GODOT_BIN instead of falling back", () => {
    const r = run(["version"], { env: { GODOT_BIN: path.join(root, "missing-godot") } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("GODOT_BIN");
  });

  it("auto-discovers a Flatpak Godots version when GODOT_BIN is empty", () => {
    const home = path.join(root, "home");
    const flatpakGodot = path.join(
      home,
      ".var/app/io.github.MakovWait.Godots/data/godot/app_userdata/Godots/versions/Godot_v4_8-stable_linux_x86_64/Godot_v4.8-stable_linux.x86_64"
    );
    fs.mkdirSync(path.dirname(flatpakGodot), { recursive: true });
    fs.copyFileSync(fakeGodot, flatpakGodot);
    fs.chmodSync(flatpakGodot, 0o755);

    const r = run(["version"], { cwd: root, env: { GODOT_BIN: "", HOME: home } });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("4.5.stable.fake");
    expect(recorded()).toEqual(["--version"]);
  });
});

describe("host-runner Godot binary setting", () => {
  const baseConfig = (extra = {}) => ({
    allowedRoots: ["/home/maxim/Projects"],
    tools: { godot_version: { argv: ["/bin/true"] } },
    ...extra,
  });

  it("validates godotBin as an optional absolute path", () => {
    const set = validateHostRunnerConfig(
      baseConfig({ godotBin: "/home/maxim/.var/app/Godot/Godot_v4.8-stable_linux.x86_64" })
    );
    expect(set.godotBin).toBe("/home/maxim/.var/app/Godot/Godot_v4.8-stable_linux.x86_64");

    expect(validateHostRunnerConfig(baseConfig()).godotBin).toBeNull();
    expect(validateHostRunnerConfig(baseConfig({ godotBin: "" })).godotBin).toBeNull();
    expect(() => validateHostRunnerConfig(baseConfig({ godotBin: "godot" }))).toThrow(/absolute path/);
  });

  it("parses godotBin in the daemon and injects GODOT_BIN for Godot tools", () => {
    const script = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("aag_daemon", ${JSON.stringify(DAEMON)})
daemon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(daemon)
base = {"allowedRoots": ["/home/maxim/Projects"], "tools": {"godot_version": {"argv": ["/bin/true"]}, "e2e_playwright": {"argv": ["/bin/true"]}}}
cfg = daemon.parse_config({**base, "godotBin": "/opt/Godot/Godot_v4.8-stable_linux.x86_64"})
assert cfg["godotBin"] == "/opt/Godot/Godot_v4.8-stable_linux.x86_64", cfg["godotBin"]
godot_env = daemon.build_env(cfg, cfg["tools"]["godot_version"], "godot_version")
assert godot_env["GODOT_BIN"] == "/opt/Godot/Godot_v4.8-stable_linux.x86_64", godot_env
preflight_env = daemon.build_env(cfg, cfg["tools"]["godot_version"], "host_preflight")
assert preflight_env["GODOT_BIN"] == "/opt/Godot/Godot_v4.8-stable_linux.x86_64", preflight_env
other_env = daemon.build_env(cfg, cfg["tools"]["e2e_playwright"], "e2e_playwright")
assert "GODOT_BIN" not in other_env, other_env
assert daemon.parse_config(base)["godotBin"] is None
try:
    daemon.parse_config({**base, "godotBin": "godot"})
except ValueError:
    pass
else:
    raise SystemExit("relative godotBin accepted")
`;
    const r = spawnSync("python3", ["-c", script], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });
});
