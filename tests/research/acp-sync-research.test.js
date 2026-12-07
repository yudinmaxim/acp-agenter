// §13.0a scenarios 1–2: baseline sync behaviour and failure/restart windows.
// All children are fake; persistence goes to a temp DATA_DIR SQLite.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-acp-sync-"));

let createAcpServer;
let buildServer, makeOpenChild, makeChild, req, textOf, extractPrefix, extractUserText, CWD;

beforeAll(async () => {
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeOpenChild, makeChild, req, textOf, extractPrefix, extractUserText, CWD } =
    await import("./harness.mjs"));
});

const MODELS = () => [
  { modelId: "prov-a/model-a", name: "A" },
  { modelId: "prov-b/model-b", name: "B" },
  { modelId: "prov-c/model-c", name: "C" },
];

async function newSession(server, out, model = "prov-a/model-a") {
  const id = out.length + 1;
  await server.handle(req(id, "session/new", { cwd: CWD, model }));
  return out.at(-1).result.sessionId;
}

async function switchModel(server, out, sessionId, value) {
  const id = out.length + 1;
  await server.handle(req(id, "session/set_config_option", { sessionId, configId: "model", value }));
  return out.at(-1);
}

async function prompt(server, out, sessionId, text, blocks) {
  const id = out.length + 1;
  const p = blocks ?? [{ type: "text", text }];
  await server.handle(req(id, "session/prompt", { sessionId, prompt: p }));
  return out.at(-1);
}

async function init(server) {
  await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
}

describe("S1 — baseline cross-provider sync", () => {
  it("1a: A→B→A live children deliver only missed entries", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);

    await prompt(server, out, sid, "alpha-1");
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "beta-1");
    await switchModel(server, out, sid, "prov-a/model-a");
    await prompt(server, out, sid, "alpha-2");

    const a = registry.get("prov-a");
    const b = registry.get("prov-b");
    const prefix = extractPrefix(a.prompts.at(-1));
    expect(prefix).toContain("beta-1");
    expect(prefix).toContain("reply-prov-b");
    expect(prefix).not.toContain("alpha-1");
    const bPrefix = extractPrefix(b.prompts[0]);
    expect(bPrefix).toContain("alpha-1");
  });

  it("1b: primary provider has NO awareness entry — relies on live child context", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    await prompt(server, out, sid, "solo-turn");
    const d = server.dialogues.get(sid);
    // children map is EMPTY for the primary provider until first park/switch.
    expect(d.children?.size ?? 0).toBe(0);
    // persisted childSessions still records awareness = history.length
    await prompt(server, out, sid, "solo-turn-2");
    const a = registry.get("prov-a");
    expect(extractPrefix(a.prompts.at(-1))).toBeNull();
  });

  it("1c: native resume seeds awareness from persisted watermark; failed resume replays from 0", async () => {
    const registry = new Map();
    const openChild = async ({ model, resumeSessionId }) => {
      const provider = String(model).split("/")[0];
      if (!registry.has(provider)) registry.set(provider, makeChild({ provider }));
      const child = registry.get(provider);
      child.resumed = Boolean(resumeSessionId);
      if (resumeSessionId) child.sessionId = resumeSessionId;
      return child;
    };
    const { server, out } = await buildServer(createAcpServer, { openChild, modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    await prompt(server, out, sid, "turn-1");
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "turn-2");

    // Restart #1: resume supported → prov-a resumed with persisted awareness.
    const { server: s2, out: o2 } = await buildServer(createAcpServer, {
      openChild: async ({ model, resumeSessionId }) => {
        const provider = String(model).split("/")[0];
        if (!registry.has(provider)) registry.set(provider, makeChild({ provider }));
        const child = registry.get(provider);
        child.resumed = Boolean(resumeSessionId);
        if (resumeSessionId) child.sessionId = resumeSessionId;
        return child;
      },
      modelCatalog: MODELS,
    });
    await init(s2);
    await s2.handle(req(90, "session/load", { sessionId: sid, cwd: CWD }));
    // Active provider after load is prov-b (last used). Switch to prov-a to
    // exercise ITS resume path: resumeSessionId + persisted awareness=2.
    await switchModel(s2, o2, sid, "prov-a/model-a");
    await prompt(s2, o2, sid, "turn-3");
    const aAfterResume = registry.get("prov-a");
    // prov-a persisted awareness covered through turn-1 (index 2 of 4 entries:
    // u1,a1,u2,a2). Resumed child claims it saw up to that watermark → missed
    // = u2,a2 (prov-b exchange) → prefix expected.
    const prefixResumed = extractPrefix(aAfterResume.prompts.at(-1));
    console.log(`[research] resumed prov-a prefix: ${JSON.stringify(prefixResumed?.slice(0, 200))}`);
    expect(prefixResumed).toContain("turn-2");
    expect(prefixResumed).not.toContain("turn-1");

    // Restart #2: resume NOT supported → fresh child, awareness=0 → full replay.
    const registry3 = new Map();
    const { server: s3, out: o3 } = await buildServer(createAcpServer, {
      openChild: async ({ model, resumeSessionId }) => {
        const provider = String(model).split("/")[0];
        if (!registry3.has(provider)) registry3.set(provider, makeChild({ provider }));
        const child = registry3.get(provider);
        child.resumed = false; // factory fell back to session/new
        return child;
      },
      modelCatalog: MODELS,
    });
    await init(s3);
    await s3.handle(req(91, "session/load", { sessionId: sid, cwd: CWD }));
    await switchModel(s3, o3, sid, "prov-a/model-a");
    await prompt(s3, o3, sid, "turn-4");
    const aFresh = registry3.get("prov-a");
    const prefixFresh = extractPrefix(aFresh.prompts.at(-1)) || "";
    expect(prefixFresh).toContain("turn-1");
    expect(prefixFresh).toContain("turn-2");
    expect(prefixFresh).toContain("turn-3");
  });
});

describe("S1 — limits and silent loss", () => {
  it("1d: >40 missed entries → only newest 40 replayed, oldest dropped", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    for (let i = 0; i < 30; i++) await prompt(server, out, sid, `a-turn-${i}`);
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-first");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    const totalLines = (prefix.match(/^(User|Assistant):/gm) || []).length;
    console.log(`[research] 60 missed entries → ${totalLines} replayed lines; ` +
      `has-a-turn-0=${prefix.includes("a-turn-0")} has-a-turn-29=${prefix.includes("a-turn-29")}`);
    expect(totalLines).toBeLessThanOrEqual(40);
    expect(prefix).not.toContain("a-turn-0");
    expect(prefix).toContain("a-turn-29");
  });

  it("1e: >24k chars → budget keeps NEWEST lines, drops oldest of window", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    // Entries are capped at 8000 chars at ingestion, so use 4 turns × ~7k
    // to exceed the 24k replay budget with real content.
    const chunk = "y".repeat(7000);
    for (let i = 0; i < 4; i++) await prompt(server, out, sid, `T${i}-${chunk}`);
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-q");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    console.log(`[research] prefix chars=${prefix.length} ` +
      `T0=${prefix.includes("T0-")} T1=${prefix.includes("T1-")} ` +
      `T2=${prefix.includes("T2-")} T3=${prefix.includes("T3-")}`);
    expect(prefix.length).toBeLessThanOrEqual(24100);
    // Budget walk is tail→head: the NEWEST missed entries survive, oldest drop.
    expect(prefix.includes("T3-")).toBe(true);
    expect(prefix.includes("T0-")).toBe(false);
  });

  it("1f: history trim at 200 entries — fresh child never sees trimmed head", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    for (let i = 0; i < 105; i++) await prompt(server, out, sid, `trim-${i}`);
    const d = server.dialogues.get(sid);
    expect(d.history.length).toBe(200);
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-after-trim");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    const markers = prefix.match(/trim-\d+/g) || [];
    console.log(`[research] 210 turns → history=200, prefix lines=${(prefix.match(/^(User|Assistant):/gm) || []).length}, ` +
      `oldest-marker=${markers[0]}, newest-marker=${markers.at(-1)}, has-trim-0=${prefix.includes("trim-0")}`);
    // Entries trimmed before prov-b existed are unreachable — structural loss.
    expect(prefix.includes("trim-0")).toBe(false);
  });

  it("1g: >8000-char entries truncated at ingestion — tail marker lost forever", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    const huge = "H".repeat(20000);
    await prompt(server, out, sid, `user-${huge}-END`);
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "check");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    const hRun = (prefix.match(/H+/g) || [""])[0].length;
    console.log(`[research] 20k user msg → H-run≈${hRun}, END-marker-present=${prefix.includes("-END")}`);
    expect(prefix.includes("-END")).toBe(false); // tail cut at 8000 chars
  });

  it("1h: non-text prompt blocks never enter history", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, { modelCatalog: MODELS });
    await init(server);
    const sid = await newSession(server, out);
    await prompt(server, out, sid, null, [
      { type: "text", text: "see image" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:///secret.txt", text: "TOPSECRET-CONTENT" } },
    ]);
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "what was that");
    const prefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    console.log(`[research] non-text in prefix: image=${prefix.includes("aGVsbG8")}, ` +
      `resource=${prefix.includes("TOPSECRET")}, text=${prefix.includes("see image")}`);
    expect(prefix).toContain("see image");
    expect(prefix).not.toContain("TOPSECRET-CONTENT");
    expect(prefix).not.toContain("aGVsbG8");
  });
});

describe("S2 — failures and recovery windows", () => {
  it("2a: RPC error on primary provider — failed turn reaches OTHER providers, not same", async () => {
    const registry = new Map();
    const { server, out } = await buildServer(createAcpServer, {
      openChild: makeOpenChild(registry),
      modelCatalog: MODELS,
    });
    await init(server);
    const sid = await newSession(server, out);
    const a = registry.get("prov-a");
    a.failArmed = true;

    const res = await prompt(server, out, sid, "do-something-risky");
    expect(res.error).toBeDefined();

    // Same provider next turn: NO context prefix (primary child has no
    // awareness entry — the live child is assumed to have seen the prompt).
    await prompt(server, out, sid, "try-again");
    expect(extractPrefix(a.prompts.at(-1))).toBeNull();

    // But the failed user text IS in history → a different provider gets it.
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-check");
    const bPrefix = extractPrefix(registry.get("prov-b").prompts[0]) || "";
    console.log(`[research] failed turn visible to prov-b: ${bPrefix.includes("do-something-risky")}, ` +
      `try-again=${bPrefix.includes("try-again")}`);
    expect(bPrefix).toContain("do-something-risky");
    expect(bPrefix).toContain("try-again");
    // "reply-prov-a" legitimately appears — it is the answer to try-again.
    // What must NOT appear is any assistant text for the FAILED turn; the
    // fake child emitted none, so history holds only user entries + reply.
  });

  it("2b: sendRpc=0 (dead child) — same behaviour: no same-provider replay", async () => {
    const registry = new Map();
    const { server, out } = await buildServer(createAcpServer, {
      openChild: makeOpenChild(registry),
      modelCatalog: MODELS,
    });
    await init(server);
    const sid = await newSession(server, out);
    await prompt(server, out, sid, "turn-ok");
    const a = registry.get("prov-a");
    const origSend = a.sendRpc;
    a.sendRpc = (m, p) => (m === "session/prompt" ? 0 : origSend(m, p));

    const res = await prompt(server, out, sid, "turn-dead");
    expect(res.error).toBeDefined();
    a.sendRpc = origSend;
    await prompt(server, out, sid, "turn-after");
    // dead-send failure: prompt never reached child; next prompt has no prefix
    // for the same provider — the "turn-dead" text lives only in history.
    expect(extractPrefix(a.prompts.at(-1))).toBeNull();
    // NOTE: if the child is truly dead, every subsequent prompt fails the same
    // way — there is no auto-reopen for the primary provider in server.js.
  });

  it("2c: partial answer then mid-turn error — partial assistant text LOST from history", async () => {
    const registry = new Map();
    const { server, out } = await buildServer(createAcpServer, {
      openChild: makeOpenChild(registry),
      modelCatalog: MODELS,
    });
    await init(server);
    const sid = await newSession(server, out);
    const a = registry.get("prov-a");
    a.partialArmed = true;

    const res = await prompt(server, out, sid, "partial-q");
    expect(res.error).toBeDefined();
    const d = server.dialogues.get(sid);
    // assistantText accumulated but pushHistory(assistant) only runs on the
    // success path → partial reply is absent from history entirely.
    console.log(`[research] history after partial-error: ${JSON.stringify(d.history)}`);
    expect(d.history.filter((e) => e.role === "assistant")).toHaveLength(0);
    expect(d.history.at(-1)?.text).toBe("partial-q");
  });

  it("2d: cancelled turn — partial assistant text IS stored as a completed exchange", async () => {
    const custom = makeChild({ provider: "prov-a", autoReply: "partial-cancel" });
    let listener = null;
    custom.onMessage = (fn) => { listener = fn; return () => {}; };
    let nid = 1;
    custom.sendRpc = (method, params) => {
      const id = nid++;
      if (method === "session/prompt") {
        custom.prompts.push(JSON.parse(JSON.stringify(params.prompt)));
        setTimeout(() => {
          listener?.({ method: "session/update", params: { sessionId: custom.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-cancel" } } } });
          listener?.({ id, result: { stopReason: "cancelled" } });
        }, 1);
      } else setTimeout(() => listener?.({ id, result: {} }), 1);
      return id;
    };
    custom.sessionMode = { values: { development: "dev" } };
    const { server, out } = await buildServer(createAcpServer, {
      openChild: async ({ model }) =>
        String(model).startsWith("prov-a") ? custom : makeChild({ provider: String(model).split("/")[0] }),
      modelCatalog: MODELS,
    });
    await init(server);
    const sid = await newSession(server, out);
    await prompt(server, out, sid, "cancel-me");
    const d = server.dialogues.get(sid);
    console.log(`[research] history after cancel: ${JSON.stringify(d.history)}`);
    // pushHistory(assistant) runs before the cancelled-awareness check → the
    // partial reply IS recorded as if the turn completed.
    expect(d.history.some((e) => e.text === "partial-cancel")).toBe(true);
    // And it will be replayed to any other provider as a normal exchange.
    await switchModel(server, out, sid, "prov-b/model-b");
    await prompt(server, out, sid, "b-after-cancel");
  });
});
