// §13.0a scenario 2 — persistence failure boundary.
// upsertAcpDialogue is mocked to fail selectively; getAcpDialogueById stays real
// so session/load reads whatever actually landed in SQLite.

import { describe, it, expect, beforeAll, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-persist-"));

let createAcpServer, buildServer, makeOpenChild, makeChild, req, extractPrefix, CWD;
let failCount = 0; // number of upcoming upserts that should throw

vi.mock("../../src/lib/db/repos/acpDialoguesRepo.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    upsertAcpDialogue: async (dialogue) => {
      if (failCount > 0) {
        failCount--;
        throw new Error("scripted persist failure");
      }
      return actual.upsertAcpDialogue(dialogue);
    },
  };
});

beforeAll(async () => {
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeOpenChild, makeChild, req, extractPrefix, CWD } = await import("./harness.mjs"));
});

const MODELS = () => [
  { modelId: "prov-a/model-a", name: "A" },
  { modelId: "prov-b/model-b", name: "B" },
];

describe("S2 — persist failure boundary", () => {
  it("single persist failure is absorbed by the built-in retry", async () => {
    const registry = new Map();
    const openChild = makeOpenChild(registry);
    const { server, out } = await buildServer(createAcpServer, { openChild, modelCatalog: MODELS });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;

    await server.handle(req(3, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "turn-1" }] }));
    // Fail exactly ONE upsert — persist() retries once after 500ms and the
    // second attempt lands, so turn-2 survives the restart.
    failCount = 1;
    await server.handle(req(4, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "turn-2-survives" }] }));
    // persist() is fire-and-forget; the 500ms retry must land before reload.
    await new Promise((r) => setTimeout(r, 800));

    const registry2 = new Map();
    const { server: s2, out: o2 } = await buildServer(createAcpServer, {
      openChild: async ({ model, resumeSessionId }) => {
        const provider = String(model).split("/")[0];
        if (!registry2.has(provider)) registry2.set(provider, makeChild({ provider }));
        const child = registry2.get(provider);
        child.resumed = Boolean(resumeSessionId);
        if (resumeSessionId) child.sessionId = resumeSessionId;
        return child;
      },
      modelCatalog: MODELS,
    });
    await s2.handle(req(90, "initialize", { params: { protocolVersion: 1 } }));
    await s2.handle(req(91, "session/load", { sessionId: sid, cwd: CWD }));
    const d2 = s2.dialogues.get(sid);
    const texts = (d2.history || []).map((e) => e.text);
    console.log(`[research] single-fail restart: history=${JSON.stringify(texts)}`);
    expect(texts).toContain("turn-2-survives");
  });

  it("two consecutive persist failures still lose the turn (retry exhausted)", async () => {
    const registry = new Map();
    const openChild = makeOpenChild(registry);
    const { server, out } = await buildServer(createAcpServer, { openChild, modelCatalog: MODELS });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;

    await server.handle(req(3, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "turn-1" }] }));
    failCount = 2; // first attempt + retry both fail
    await server.handle(req(4, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "turn-2-lost" }] }));
    await new Promise((r) => setTimeout(r, 800));

    const registry2 = new Map();
    const { server: s2 } = await buildServer(createAcpServer, {
      openChild: async ({ model, resumeSessionId }) => {
        const provider = String(model).split("/")[0];
        if (!registry2.has(provider)) registry2.set(provider, makeChild({ provider }));
        const child = registry2.get(provider);
        child.resumed = Boolean(resumeSessionId);
        if (resumeSessionId) child.sessionId = resumeSessionId;
        return child;
      },
      modelCatalog: MODELS,
    });
    await s2.handle(req(90, "initialize", { params: { protocolVersion: 1 } }));
    await s2.handle(req(91, "session/load", { sessionId: sid, cwd: CWD }));
    const d2 = s2.dialogues.get(sid);
    const texts = (d2.history || []).map((e) => e.text);
    console.log(`[research] double-fail restart: history=${JSON.stringify(texts)}`);
    // Documented residual window: retry exhausted → turn lost for all
    // future providers. This is the case an outbox/queue would be needed for.
    expect(texts).toContain("turn-1");
    expect(texts).not.toContain("turn-2-lost");
  });
});
