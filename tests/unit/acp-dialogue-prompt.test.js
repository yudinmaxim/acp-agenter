// Web-initiated prompts: streaming, load-replay filtering, permission
// auto-answers and error disposal against a scripted fake ACP child.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-dialogue-prompt-"));
process.env.DATA_DIR = DATA_DIR;
process.env.ACPAGENTER_HOST_RUNNER = "0";
process.env.NINEROUTER_HOST_RUNNER = "0";
process.env.ACPAGENTER_SQLANG_BIN = "/nonexistent/sqlang";

const CWD = path.join(DATA_DIR, "project");
mkdirSync(CWD, { recursive: true });

let repo;
let runAcpDialoguePrompt;

beforeAll(async () => {
  repo = await import("../../src/lib/db/repos/acpDialoguesRepo.js");
  ({ runAcpDialoguePrompt } = await import("../../src/lib/acpDialoguePrompt.js"));
});

function textOf(prompt) {
  return (Array.isArray(prompt) ? prompt : [])
    .map((block) => (block?.type === "text" ? block.text : ""))
    .join("\n");
}

async function waitFor(check, { timeout = 2000, interval = 20 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("waitFor timed out");
}

function makeChild({
  provider = "codex-acp",
  reply = "hello there",
  permission = null,
  failAfterPartial = false,
} = {}) {
  const state = {
    provider,
    sessionId: "child-sess-1",
    currentModel: "model-x",
    catalog: [],
    sessionMode: { values: { development: "dev", planning: "plan" } },
    resumed: false,
    prompts: [],
    rawRequests: [],
    replies: [],
    disposed: false,
  };
  let listener = null;
  let nextId = 1;

  const emit = (message) => listener?.(message);
  state.onMessage = (fn) => {
    listener = fn;
    return () => {
      if (listener === fn) listener = null;
    };
  };
  state.sendRpc = (method, params) => {
    const id = nextId++;
    if (method !== "session/prompt") {
      setTimeout(() => emit({ jsonrpc: "2.0", id, result: {} }), 1);
      return id;
    }
    state.prompts.push(JSON.parse(JSON.stringify(params.prompt)));
    const finish = (text) => {
      if (failAfterPartial) {
        if (text) {
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: state.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            },
          });
        }
        emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "boom" } });
        return;
      }
      for (const part of String(text).match(/.{1,3}/gs) || []) {
        emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: state.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } },
          },
        });
      }
      emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
    };

    setTimeout(() => {
      if (!permission) {
        finish(reply);
        return;
      }
      emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: state.sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tool-1", kind: permission.kind || "execute" },
        },
      });
      state.pendingPermission = (msg) => {
        state.replies.push(msg);
        setTimeout(() => finish(permission.afterReply || "done"), 5);
      };
      emit({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: state.sessionId,
          toolCall: {
            toolCallId: "tool-1",
            kind: "other",
            rawInput: permission.rawInput || { command: "rm -rf /" },
            locations: permission.locations || [],
          },
          options: [
            { optionId: "once", kind: "allow_once" },
            { optionId: "always", kind: "allow_always" },
            { optionId: "reject", kind: "reject_once" },
          ],
        },
      });
    }, 1);
    return id;
  };
  state.sendRpcRaw = (message) => {
    state.rawRequests.push(message);
    if (state.pendingPermission) {
      const fn = state.pendingPermission;
      state.pendingPermission = null;
      fn(message);
    }
    return true;
  };
  state.dispose = () => {
    state.disposed = true;
  };
  return state;
}

async function saveDialogue(id, extra = {}) {
  await repo.upsertAcpDialogue({
    id,
    cwd: CWD,
    provider: "codex-acp",
    currentModel: "model-x",
    history: [
      { role: "user", text: "old question" },
      { role: "assistant", text: "old answer" },
    ],
    transcript: [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "old answer" },
      },
    ],
    ...extra,
  });
}

describe("web dialogue prompt runner", () => {
  it("loads the stored dialogue, streams only the new reply and persists it", async () => {
    await saveDialogue("d-stream");
    const child = makeChild({ reply: "hello there" });
    const opened = [];
    const chunks = [];
    const result = await runAcpDialoguePrompt({
      dialogueId: "d-stream",
      text: "new question",
      openChild: async (opts) => {
        opened.push(opts);
        return child;
      },
      onEvent: (event) => {
        if (event.type === "chunk") chunks.push(event.text);
      },
    });

    expect(chunks.join("")).toBe("hello there");
    expect(result.stopReason).toBe("end_turn");
    expect(opened).toHaveLength(1);
    expect(opened[0].model).toBe("codex-acp/model-x");
    expect(opened[0].cwd).toBe(CWD);
    // History tail was merged as context; the actual request remains last.
    expect(textOf(child.prompts[0]).endsWith("new question")).toBe(true);
    expect(child.disposed).toBe(true);

    const stored = await waitFor(async () => {
      const dialogue = await repo.getAcpDialogueById("d-stream");
      return dialogue.history.at(-1)?.text === "hello there" ? dialogue : null;
    });
    expect(stored.history.at(-2)).toMatchObject({ role: "user", text: "new question" });
    expect(stored.history.at(-1)).toMatchObject({ role: "assistant", text: "hello there" });
  });

  it("answers session/request_permission from the configured policy", async () => {
    await saveDialogue("d-perm");
    const child = makeChild({
      permission: { kind: "execute", rawInput: { command: "rm -rf /" }, afterReply: "blocked" },
    });
    const chunks = [];
    await runAcpDialoguePrompt({
      dialogueId: "d-perm",
      text: "run it",
      policy: { execute: { inside: "deny", outside: "deny" } },
      openChild: async () => child,
      onEvent: (event) => {
        if (event.type === "chunk") chunks.push(event.text);
      },
    });

    expect(chunks.join("")).toBe("blocked");
    expect(child.replies).toHaveLength(1);
    expect(child.replies[0].result.outcome).toEqual({ outcome: "selected", optionId: "reject" });
    expect(child.disposed).toBe(true);
  });

  it("rejects on child prompt error, keeps partial chunks and disposes the child", async () => {
    await saveDialogue("d-error");
    const child = makeChild({ reply: "partial", failAfterPartial: true });
    const chunks = [];
    await expect(runAcpDialoguePrompt({
      dialogueId: "d-error",
      text: "break",
      openChild: async () => child,
      onEvent: (event) => {
        if (event.type === "chunk") chunks.push(event.text);
      },
    })).rejects.toThrow(/boom/);

    expect(chunks.join("")).toBe("partial");
    expect(child.disposed).toBe(true);
    const stored = await waitFor(async () => {
      const dialogue = await repo.getAcpDialogueById("d-error");
      return dialogue.history.at(-1)?.status === "error" ? dialogue : null;
    });
    expect(stored.history.at(-1)).toMatchObject({ role: "user", text: "break", status: "error" });
  });

  it("rejects missing dialogues with a 404 error", async () => {
    await expect(runAcpDialoguePrompt({
      dialogueId: "missing-dialogue",
      text: "hello",
      openChild: async () => makeChild(),
    })).rejects.toMatchObject({ status: 404 });
  });
});
