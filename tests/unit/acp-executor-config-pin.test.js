// Regression: a turn that needs a config pin must still reach session/prompt.
//
// The pin helper lives inside the SSE stream's start() method. When it reached
// back through `this.acp`, `this` was the stream source, the TypeError was
// swallowed by the transport's JSON-parse catch, and the turn hung forever with
// no output. A fake child that answers the pin is enough to catch that.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-acp-pin-"));
process.env.CLI_CODEX_ACP_BIN = process.execPath;
process.env.CLI_CODEX_BIN = process.execPath;

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({
  spawn: (...args) => spawnMock(...args),
}));

const { CodexAcpExecutor } = await import("open-sse/executors/codex-acp.js");

function makeFakeChild() {
  const child = new EventEmitter();
  child.writes = [];
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.write = (data) => {
    child.writes.push(String(data));
    try {
      handle(JSON.parse(String(data).trim()));
    } catch {
      /* ignore */
    }
    return true;
  };
  child.stdin.end = () => {
    child.stdin.destroyed = true;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.kill = () => {
    child.killed = true;
  };

  const send = (obj) => child.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
  const notify = (sessionUpdate, extra = {}) =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fake-session",
        update: { sessionUpdate, content: { type: "text", text: "" }, ...extra },
      },
    });

  function handle(msg) {
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: true },
            promptCapabilities: { image: true },
          },
        },
      });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "fake-session",
          models: { availableModels: [{ modelId: "model-a[low]" }], currentModelId: "model-a[low]" },
          configOptions: [
            {
              id: "model",
              category: "model",
              name: "Model",
              type: "select",
              currentValue: "model-a",
              options: [{ value: "model-a" }, { value: "model-b" }],
            },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "session/prompt") {
      notify("agent_message_chunk", { content: { type: "text", text: "pong" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }

  return child;
}

const readWithTimeout = (reader, ms) =>
  Promise.race([
    reader.read(),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), ms)),
  ]);

async function runExecute() {
  const child = makeFakeChild();
  spawnMock.mockImplementation(() => child);
  const executor = new CodexAcpExecutor();
  const { response } = await executor.execute({
    model: "model-b",
    body: { messages: [{ role: "user", content: "hi" }] },
    credentials: {},
    acpPermissions: {},
    acpSessionDefaults: {},
    mcpProxyTargets: [],
    proxyOptions: null,
    signal: null,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let acc = "";
  for (;;) {
    const { value, done, timeout } = await readWithTimeout(reader, 5000);
    if (timeout) {
      await reader.cancel().catch(() => {});
      break;
    }
    if (done) break;
    acc += decoder.decode(value);
  }
  return { acc, child };
}

beforeEach(() => {
  spawnMock.mockReset();
});

describe("config pin flow", () => {
  it("pins the model and still sends the prompt", async () => {
    const { acc, child } = await runExecute();
    const sent = child.writes.map((w) => JSON.parse(w.trim()));
    const pin = sent.find((m) => m.method === "session/set_config_option");
    expect(pin?.params).toMatchObject({ configId: "model", value: "model-b" });
    expect(sent.some((m) => m.method === "session/prompt")).toBe(true);
    expect(acc).toContain("pong");
  }, 20000);
});
