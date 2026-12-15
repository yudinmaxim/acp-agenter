// Regression: codex-acp sessions must disable Codex's inner bwrap sandbox.
// Inside the container bwrap cannot mount /proc, so every shell tool failed
// with "bwrap: Can't mount proc on /newroot/proc" before the agent saw a prompt.
// The override travels in CODEX_CONFIG (the adapter's JSON config override),
// never by rewriting the host bind-mounted ~/.codex/config.toml.

import { describe, it, expect, beforeEach, afterEach } from "vitest";

const { codexAcpEnv } = await import("open-sse/executors/codex-acp.js");

const KEYS = ["CODEX_CONFIG", "CODEX_SANDBOX_MODE", "CLI_CODEX_BIN"];
let saved;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("codexAcpEnv sandbox override", () => {
  it("injects danger-full-access when nothing is configured", () => {
    expect(JSON.parse(codexAcpEnv().CODEX_CONFIG)).toEqual({ sandbox_mode: "danger-full-access" });
  });

  it("honours CODEX_SANDBOX_MODE", () => {
    process.env.CODEX_SANDBOX_MODE = "workspace-write";
    expect(JSON.parse(codexAcpEnv().CODEX_CONFIG)).toEqual({ sandbox_mode: "workspace-write" });
  });

  it("keeps an explicit CODEX_CONFIG sandbox_mode untouched", () => {
    process.env.CODEX_CONFIG = JSON.stringify({ sandbox_mode: "read-only", model: "gpt-6-luna" });
    const env = codexAcpEnv();
    expect(JSON.parse(env.CODEX_CONFIG)).toEqual({ sandbox_mode: "read-only", model: "gpt-6-luna" });
  });

  it("adds the override to an explicit CODEX_CONFIG without dropping its keys", () => {
    process.env.CODEX_CONFIG = JSON.stringify({ model: "gpt-6-luna" });
    expect(JSON.parse(codexAcpEnv().CODEX_CONFIG)).toEqual({
      model: "gpt-6-luna",
      sandbox_mode: "danger-full-access",
    });
  });

  it("does not replace a malformed CODEX_CONFIG", () => {
    process.env.CODEX_CONFIG = "{not json";
    expect(codexAcpEnv().CODEX_CONFIG).toBe("{not json");
  });
});
