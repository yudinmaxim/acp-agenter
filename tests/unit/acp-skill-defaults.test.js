// host-console (hostrunner) is the baseline skill: ACP config options expose
// one explicit skill, so task skills must never replace host instructions.
// Covered here: the bundled default resolves, multi-skill prompt composition
// and the ACP server injecting both the default and the selected skill once.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-skill-defaults-"));
const CWD = path.join(DATA_DIR, "project");
mkdirSync(CWD, { recursive: true });
process.env.DATA_DIR = DATA_DIR;
process.env.ACPAGENTER_HOST_RUNNER = "0";
process.env.NINEROUTER_HOST_RUNNER = "0";
process.env.ACPAGENTER_SQLANG_BIN = "/nonexistent/sqlang";

let applyAgentSkills;
let agentSkillReceipts;
let DEFAULT_SKILL_IDS;
let resolveDefaultAgentSkills;
let updateSkillState;
let createAcpServer;

beforeAll(async () => {
  ({ applyAgentSkills, agentSkillReceipts } = await import("../../open-sse/executors/lib/acpCommon.js"));
  ({ DEFAULT_SKILL_IDS } = await import("../../src/shared/constants/skills.js"));
  ({ resolveDefaultAgentSkills, updateSkillState } = await import("../../src/lib/agentSkills.js"));
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
});

afterAll(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fakeChild() {
  let listener = null;
  let nextId = 100;
  const state = {
    provider: "codex-acp",
    sessionId: "child-defaults",
    currentModel: "gpt-5.4",
    catalog: [],
    prompts: [],
    disposed: false,
    onMessage(fn) {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
    sendRpc(method, params) {
      if (method !== "session/prompt") return undefined;
      const id = nextId++;
      state.prompts.push(params.prompt);
      setTimeout(() => {
        listener?.({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: state.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
          },
        });
        listener?.({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 5);
      return id;
    },
    dispose() {
      state.disposed = true;
    },
  };
  return state;
}

function promptText(prompt) {
  return (Array.isArray(prompt) ? prompt : [])
    .map((block) => (block?.type === "text" ? block.text : ""))
    .join("\n");
}

async function setupSession({ selectedSkill, selectedSkills, baseline, resolveSkill } = {}) {
  const out = [];
  const child = fakeChild();
  const skills = {
    "host-console": { id: "host-console", name: "Консоль хоста", content: "HOST SKILL BODY" },
    aae: { id: "aae", name: "Agentic Algorithm Engineering", content: "AAE SKILL BODY" },
    designmd: { id: "designmd", name: "Design system", content: "DESIGN SKILL BODY" },
  };
  const server = createAcpServer({
    write: (frame) => out.push(frame),
    openChild: async () => child,
    modelCatalog: () => [{ modelId: "codex-acp/gpt-5.4", name: "GPT 5.4" }],
    resolveSkill: resolveSkill ?? (async (id) => skills[id] ?? null),
    log: () => {},
  });
  await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  await server.handle({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: CWD } });
  const sessionId = out[1].result.sessionId;
  const slotIds = ["acp-agenter_skill", "acp-agenter_skill_2", "acp-agenter_skill_3"];
  const selections = selectedSkills ?? (selectedSkill ? [selectedSkill] : []);
  let requestId = 3;
  for (const [index, value] of selections.entries()) {
    await server.handle({
      jsonrpc: "2.0",
      id: requestId++,
      method: "session/set_config_option",
      params: { sessionId, configId: slotIds[index] || slotIds[0], value },
    });
  }
  if (baseline) {
    await server.handle({
      jsonrpc: "2.0",
      id: requestId++,
      method: "session/set_config_option",
      params: { sessionId, configId: "acp-agenter_baseline", value: baseline },
    });
  }
  return { server, child, out, sessionId };
}

describe("default host-console skill", () => {
  it("ships host-console as the bundled default skill", async () => {
    expect(DEFAULT_SKILL_IDS).toContain("host-console");
    const defaults = await resolveDefaultAgentSkills();
    expect(defaults.map((skill) => skill.id)).toEqual(["host-console"]);
    expect(defaults[0].content).toContain("hostrunner");
  });

  it("skips the default when the operator disables it", async () => {
    await updateSkillState("host-console", { enabled: false });
    try {
      expect(await resolveDefaultAgentSkills()).toEqual([]);
    } finally {
      await updateSkillState("host-console", { enabled: true });
    }
  });

  it("composes multiple skills in order with a receipt for each", () => {
    const skills = [
      { id: "host-console", name: "Host", content: "HOST BODY" },
      { id: "aae", name: "AAE", content: "AAE BODY" },
    ];
    const prompt = applyAgentSkills("do the thing", skills);
    expect(prompt).toContain("[AcpAgenter skill: host-console — Host]");
    expect(prompt).toContain("[AcpAgenter skill: aae — AAE]");
    expect(prompt.indexOf("HOST BODY")).toBeLessThan(prompt.indexOf("AAE BODY"));
    expect(prompt.endsWith("do the thing")).toBe(true);
    expect(agentSkillReceipts(skills)).toBe(
      "Using skill: host-console (Host).\n\nUsing skill: aae (AAE).\n\n"
    );
  });

  it("injects the default alongside a selected skill once per child session", async () => {
    const { server, child, out, sessionId } = await setupSession({ selectedSkill: "aae" });

    await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "first" }] },
    });

    const firstPrompt = promptText(child.prompts[0]);
    expect(firstPrompt).toContain("[AcpAgenter skill: host-console — Консоль хоста]");
    expect(firstPrompt).toContain("HOST SKILL BODY");
    expect(firstPrompt).toContain("[AcpAgenter skill: aae — Agentic Algorithm Engineering]");
    expect(firstPrompt).toContain("AAE SKILL BODY");
    expect(firstPrompt.endsWith("first")).toBe(true);

    const updates = out.filter((frame) => frame.method === "session/update" && frame.params?.update?.sessionUpdate === "agent_message_chunk");
    expect(updates.at(-1).params.update.content.text).toBe(
      "Using skill: host-console (Консоль хоста).\n\nUsing skill: aae (Agentic Algorithm Engineering).\n\nok"
    );

    await server.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "second" }] },
    });
    expect(promptText(child.prompts[1])).not.toContain("HOST SKILL BODY");
    expect(promptText(child.prompts[1])).not.toContain("AAE SKILL BODY");
    const secondUpdates = out.filter((frame) => frame.method === "session/update" && frame.params?.update?.sessionUpdate === "agent_message_chunk");
    expect(secondUpdates.at(-1).params.update.content.text).toBe("ok");
  });

  it("does not duplicate host-console when it is the selected skill", async () => {
    const { server, child, sessionId } = await setupSession({ selectedSkill: "host-console" });
    await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    const prompt = promptText(child.prompts[0]);
    expect(prompt.match(/\[AcpAgenter skill: host-console/g)).toHaveLength(1);
  });

  it("still injects the default when no skill is selected", async () => {
    const { server, child, sessionId } = await setupSession();
    await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    expect(promptText(child.prompts[0])).toContain("[AcpAgenter skill: host-console");
  });

  it("applies three explicit skill slots in parallel, once each", async () => {
    // host-console sits in a slot AND is the baseline: still one copy.
    const { server, child, sessionId } = await setupSession({
      selectedSkills: ["host-console", "aae", "designmd"],
    });
    await server.handle({
      jsonrpc: "2.0",
      id: 20,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    const prompt = promptText(child.prompts[0]);
    expect(prompt).toContain("HOST SKILL BODY");
    expect(prompt).toContain("AAE SKILL BODY");
    expect(prompt).toContain("DESIGN SKILL BODY");
    expect(prompt.match(/\[AcpAgenter skill: host-console/g)).toHaveLength(1);
  });

  it("drops the baseline skills when the session switches them off", async () => {
    const { server, child, sessionId } = await setupSession({ selectedSkill: "aae", baseline: "off" });
    await server.handle({
      jsonrpc: "2.0",
      id: 20,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
    });
    const prompt = promptText(child.prompts[0]);
    expect(prompt).toContain("AAE SKILL BODY");
    expect(prompt).not.toContain("HOST SKILL BODY");
  });
});
