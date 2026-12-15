// Regression: the entrypoint used to append `sandbox_mode` at EOF. Once the
// config ends with a [table] (plugins, mcp_servers, ...), TOML puts that key
// inside the table — Codex sees no root setting, starts bwrap, and every shell
// tool fails. This test runs the real entrypoint helper against temp configs.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTOML } from "confbox";

const { ensureCodexSandbox } = await import("../../scripts/ensure-codex-sandbox.mjs");

let tmp;
let configPath;

const raw = (p) => fs.readFileSync(p, "utf8");

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sandbox-"));
  configPath = path.join(tmp, "config.toml");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("ensureCodexSandbox", () => {
  it("repairs the old EOF append that landed inside the last [table]", () => {
    fs.writeFileSync(configPath, [
      'model = "gpt-6-luna"',
      "",
      "[mcp_servers.kompas3d.env]",
      'KOMPAS_BRIDGE_SOCKET = "/tmp/kompas-bridge/bridge.sock"',
      'sandbox_mode = "danger-full-access"',
      "",
    ].join("\n"));

    expect(ensureCodexSandbox({ configPath }).changed).toBe(true);

    const cfg = parseTOML(raw(configPath));
    expect(cfg.sandbox_mode).toBe("danger-full-access");
    expect(cfg.mcp_servers.kompas3d.env).toEqual({ KOMPAS_BRIDGE_SOCKET: "/tmp/kompas-bridge/bridge.sock" });
    // Key must be before the first table header, not merely present.
    const lines = raw(configPath).split("\n");
    const keyLine = lines.findIndex((l) => /^sandbox_mode =/.test(l));
    const tableLine = lines.findIndex((l) => /^\[/.test(l));
    expect(keyLine).toBeLessThan(tableLine);
  });

  it("inserts the root key into a config made entirely of tables", () => {
    fs.writeFileSync(configPath, "[features]\njs_repl = false\n");

    ensureCodexSandbox({ configPath, mode: "danger-full-access" });

    expect(parseTOML(raw(configPath)).sandbox_mode).toBe("danger-full-access");
    expect(parseTOML(raw(configPath)).features).toEqual({ js_repl: false });
  });

  it("leaves an explicit root setting alone and is idempotent", () => {
    fs.writeFileSync(configPath, 'sandbox_mode = "workspace-write"\n\n[features]\njs_repl = false\n');

    expect(ensureCodexSandbox({ configPath })).toEqual({ changed: false, reason: "root-explicit" });
    expect(raw(configPath)).toBe('sandbox_mode = "workspace-write"\n\n[features]\njs_repl = false\n');
  });

  it("creates the config when it is missing", () => {
    expect(ensureCodexSandbox({ configPath, mode: "read-only" }).changed).toBe(true);
    expect(parseTOML(raw(configPath)).sandbox_mode).toBe("read-only");
  });
});
