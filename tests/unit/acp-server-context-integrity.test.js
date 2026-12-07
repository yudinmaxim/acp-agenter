// Context-integrity fixes for the ACP [Context update] replay (research
// report §A): truncation markers, failed/cancelled turn statuses, and
// replay-time secret redaction. Fake children only; temp DATA_DIR.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-acp-integrity-"));

let createAcpServer, buildServer, makeChild, makeOpenChild, req, extractPrefix, CWD;

beforeAll(async () => {
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeChild, makeOpenChild, req, extractPrefix, CWD } = await import("../research/harness.mjs"));
});

const MODELS = () => [
  { modelId: "prov-a/model-a", name: "A" },
  { modelId: "prov-b/model-b", name: "B" },
];

async function setup() {
  const ctx = await buildServer(createAcpServer, { modelCatalog: MODELS });
  await ctx.server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
  await ctx.server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
  const sid = ctx.out.at(-1).result.sessionId;
  return { ...ctx, sid };
}

const prompt = (server, out, sid, text, id = out.length + 1) =>
  server.handle(req(id, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }));
const switchTo = (server, out, sid, value, id = out.length + 1) =>
  server.handle(req(id, "session/set_config_option", { sessionId: sid, configId: "model", value }));

describe("context replay integrity", () => {
  it("marks omitted entries when the 40-entry window truncates", async () => {
    const { server, out, registry, sid } = await setup();
    for (let i = 0; i < 30; i++) await prompt(server, out, sid, `t-${i}`);
    await switchTo(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]);
    expect(prefix).toContain("entries omitted");
    expect(prefix).toContain("context truncated");
  });

  it("marks trimmed history after the 200-entry cap", async () => {
    const { server, out, registry, sid } = await setup();
    for (let i = 0; i < 105; i++) await prompt(server, out, sid, `trim-${i}`);
    await switchTo(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]);
    expect(prefix).toContain("trimmed and is no longer available");
  });

  it("renders [turn failed] for a failed exchange", async () => {
    const registry = new Map();
    const { server, out, sid } = await buildServer(createAcpServer, {
      openChild: makeOpenChild(registry),
      modelCatalog: MODELS,
    }).then(async (ctx) => {
      await ctx.server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
      await ctx.server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
      return { ...ctx, sid: ctx.out.at(-1).result.sessionId };
    });
    registry.get("prov-a").failArmed = true;
    await prompt(server, out, sid, "boom-turn");
    await switchTo(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]);
    expect(prefix).toContain("boom-turn");
    expect(prefix).toContain("[turn failed]");
  });

  it("renders [cancelled] for a cancelled turn with partial reply", async () => {
    const custom = makeChild({ provider: "prov-a", autoReply: "half-ans" });
    let listener = null;
    custom.onMessage = (fn) => { listener = fn; return () => {}; };
    let nid = 1;
    custom.sendRpc = (method, params) => {
      const id = nid++;
      if (method === "session/prompt") {
        custom.prompts.push(JSON.parse(JSON.stringify(params.prompt)));
        setTimeout(() => {
          listener?.({ method: "session/update", params: { sessionId: custom.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "half-ans" } } } });
          listener?.({ id, result: { stopReason: "cancelled" } });
        }, 1);
      } else setTimeout(() => listener?.({ id, result: {} }), 1);
      return id;
    };
    custom.sessionMode = { values: { development: "dev" } };
    const otherChildren = [];
    const { server, out } = await buildServer(createAcpServer, {
      openChild: async ({ model }) => {
        if (String(model).startsWith("prov-a")) return custom;
        const c = makeChild({ provider: "prov-b" });
        otherChildren.push(c);
        return c;
      },
      modelCatalog: MODELS,
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;
    await prompt(server, out, sid, "cancel-me");
    await switchTo(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");
    const d = server.dialogues.get(sid);
    expect(d.history.find((e) => e.text === "cancel-me")?.status).toBe("cancelled");
    expect(d.history.find((e) => e.text === "half-ans")?.status).toBe("cancelled");
    const prefix = extractPrefix(otherChildren[0].prompts[0]);
    expect(prefix).toContain("[cancelled]");
    expect(prefix).toContain("half-ans");
  });

  it("redacts common secret shapes in cross-provider replay but keeps storage raw", async () => {
    const registry = new Map();
    const { server, out } = await buildServer(createAcpServer, {
      openChild: makeOpenChild(registry),
      modelCatalog: MODELS,
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: CWD, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;

    const secret = "sk-FAKE1234567890abcdef";
    await prompt(server, out, sid, `configure api_key=${secret} and Bearer tok_abcdefghijklmnop`);
    await switchTo(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");

    const prefix = extractPrefix(registry.get("prov-b").prompts[0]);
    expect(prefix).not.toContain(secret);
    expect(prefix).not.toContain("tok_abcdefghijklmnop");
    expect(prefix).toContain("[redacted");
    // storage stays faithful — redaction is render-time only
    const d = server.dialogues.get(sid);
    expect(d.history.some((e) => e.text.includes(secret))).toBe(true);
  });
});
