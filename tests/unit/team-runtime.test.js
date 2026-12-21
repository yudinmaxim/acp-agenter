// Team orchestration runtime (P1): @mention routing, per-member child
// sessions, mail auto-wake, blackboard sync, addressing rejections.
// Fake openChild — no real ACP agents. Temp DATA_DIR, fictional data.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-team-rt-"));
process.env.PORT = "29997";

let repo, dlgRepo, rt;

beforeAll(async () => {
  repo = await import("../../src/lib/db/repos/teamRepo.js");
  dlgRepo = await import("../../src/lib/db/repos/acpDialoguesRepo.js");
  rt = await import("../../src/lib/team/runtime.js");
});

let rpcSeq = 0;

/** Scripted child: emits one chunk + end_turn on session/prompt. */
function fakeChild(provider, onPrompt) {
  const subs = new Set();
  return {
    provider,
    sessionId: `sess-${provider}-${++rpcSeq}`,
    currentModel: "m1",
    onMessage(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    sendRpcRaw() {
      return true;
    },
    sendRpc(method, params) {
      const id = ++rpcSeq;
      if (method !== "session/prompt") return id;
      queueMicrotask(async () => {
        try {
          await onPrompt?.(params.prompt);
        } catch { /* scripted hook is best-effort */ }
        for (const cb of [...subs]) {
          cb({
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `reply-from-${provider}` },
              },
            },
          });
        }
        for (const cb of [...subs]) {
          cb({ id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
        }
      });
      return id;
    },
    dispose() {},
  };
}

async function makeDialogue(id, team) {
  await dlgRepo.upsertAcpDialogue({
    id,
    cwd: "/tmp",
    provider: "prov-a",
    currentModel: "m1",
    transcript: [],
    childSessions: {},
    history: [],
  });
  return repo.upsertTeam({
    dialogueId: id,
    name: "rt",
    lead: "lead" in team ? team.lead : "lead",
    roster: team.roster,
  });
}

function makeOpenChild(opened, hooks = {}) {
  return async ({ model }) => {
    const provider = model.includes("/") ? model.split("/")[0] : model;
    opened.push(model);
    return fakeChild(provider, hooks[provider] || null);
  };
}

describe("team runtime routing", () => {
  it("routes @mention to that member and auto-wakes mail recipients", async () => {
    const team = await makeDialogue("dlg-rt-1", {
      roster: [
        { name: "lead", provider: "prov-a" },
        { name: "worker", provider: "prov-b" },
      ],
    });
    const opened = [];
    // worker's turn sends mail to lead — simulates a team_send tool call.
    const openChild = makeOpenChild(opened, {
      "prov-b": async () => {
        await repo.addInboxMessage({
          teamId: team.id,
          toAgent: "lead",
          fromAgent: "worker",
          kind: "request",
          body: "ping?",
        });
      },
    });
    const events = [];
    const res = await rt.runTeamDialoguePrompt({
      dialogueId: "dlg-rt-1",
      text: "@worker do the thing",
      team,
      openChild,
      getPolicy: () => null,
      onEvent: (e) => events.push(e),
      log: () => {},
    });

    expect(res.turns).toBe(2); // worker task turn + lead mail wake
    expect(opened).toEqual(["prov-b", "prov-a"]);

    const stored = await dlgRepo.getAcpDialogueById("dlg-rt-1");
    const agents = stored.history.filter((h) => h.role === "assistant").map((h) => h.agent);
    expect(agents).toEqual(["worker", "lead"]);

    // Both replies were auto-posted to the blackboard.
    const board = await repo.listBlackboard({ teamId: team.id });
    expect(board.map((b) => b.author).sort()).toEqual(["lead", "worker"]);

    // Lead's child session was persisted under the team: key for resume.
    expect(stored.childSessions["team:lead"]?.childSessionId).toBeTruthy();
    expect(stored.childSessions["team:worker"]?.childSessionId).toBeTruthy();

    const kinds = events.filter((e) => e.type === "team").map((e) => e.event);
    expect(kinds).toContain("route");
    expect(kinds).toContain("member_start");
    expect(kinds).toContain("member_done");
    expect(events.some((e) => e.type === "chunk" && e.agent === "worker")).toBe(true);
  });

  it("defaults to the lead when there is no mention", async () => {
    const team = await makeDialogue("dlg-rt-2", {
      roster: [
        { name: "lead", provider: "prov-a" },
        { name: "worker", provider: "prov-b" },
      ],
    });
    const opened = [];
    const res = await rt.runTeamDialoguePrompt({
      dialogueId: "dlg-rt-2",
      text: "hello team",
      team,
      openChild: makeOpenChild(opened),
      getPolicy: () => null,
      onEvent: () => {},
      log: () => {},
    });
    expect(res.turns).toBe(1);
    expect(opened).toEqual(["prov-a"]);
  });

  it("rejects unknown members and lead-less teams without mentions", async () => {
    const team = await makeDialogue("dlg-rt-3", {
      lead: null,
      roster: [{ name: "solo", provider: "prov-a" }],
    });
    const openChild = makeOpenChild([]);
    await expect(
      rt.runTeamDialoguePrompt({
        dialogueId: "dlg-rt-3",
        text: "@ghost hi",
        team,
        openChild,
        getPolicy: () => null,
        onEvent: () => {},
        log: () => {},
      }),
    ).rejects.toThrow(/unknown team member/);
    await expect(
      rt.runTeamDialoguePrompt({
        dialogueId: "dlg-rt-3",
        text: "hello",
        team,
        openChild,
        getPolicy: () => null,
        onEvent: () => {},
        log: () => {},
      }),
    ).rejects.toThrow(/no lead/);
    // Direct mention still works without a lead.
    const res = await rt.runTeamDialoguePrompt({
      dialogueId: "dlg-rt-3",
      text: "@solo hi",
      team,
      openChild,
      getPolicy: () => null,
      onEvent: () => {},
      log: () => {},
    });
    expect(res.turns).toBe(1);
  });

  it("ignores decorator and scoped-package @tokens", async () => {
    const team = await makeDialogue("dlg-rt-4", {
      lead: "solo",
      roster: [{ name: "solo", provider: "prov-a" }],
    });
    const res = await rt.runTeamDialoguePrompt({
      dialogueId: "dlg-rt-4",
      text: "use @Component( and @scope/pkg with @solo please",
      team,
      openChild: makeOpenChild([]),
      getPolicy: () => null,
      onEvent: () => {},
      log: () => {},
    });
    expect(res.turns).toBe(1);
  });
});
