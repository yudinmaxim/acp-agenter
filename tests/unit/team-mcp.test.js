// Built-in agent-team MCP server (orchestration P0): JSON-RPC handler, repo
// storage, roster validation. Temp DATA_DIR, fictional data.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-team-mcp-"));
process.env.PORT = "29998";

let mcp, repo;

beforeAll(async () => {
  mcp = await import("../../src/lib/team/mcpServer.js");
  repo = await import("../../src/lib/db/repos/teamRepo.js");
});

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const call = (id, name, args, ctx) =>
  mcp.handleTeamMcpPayload(rpc(id, "tools/call", { name, arguments: args }), ctx);

async function makeTeam() {
  return repo.upsertTeam({
    dialogueId: "dlg-team-test",
    name: "test-team",
    lead: "lead",
    roster: [
      { name: "lead", provider: "codex-acp", model: "gpt-5" },
      { name: "builder", provider: "cursor-acp" },
      { name: "reviewer", provider: "opencode-acp" },
    ],
  });
}

describe("teamRepo", () => {
  it("upserts a team and resolves members", async () => {
    const team = await makeTeam();
    expect(team.id).toBeTruthy();
    expect(team.roster).toHaveLength(3);
    expect(repo.resolveTeamAgent(team, { provider: "cursor-acp" })).toBe("builder");
    expect(repo.resolveTeamAgent(team, { provider: "codex-acp", model: "gpt-5" })).toBe("lead");
    expect(repo.resolveTeamAgent(team, { provider: "unknown" })).toBe("unknown");
    const byDialogue = await repo.getTeamByDialogueId("dlg-team-test");
    expect(byDialogue.id).toBe(team.id);
  });

  it("rejects invalid rosters", async () => {
    await expect(repo.upsertTeam({ dialogueId: "d1", roster: [] })).rejects.toThrow(/non-empty/);
    await expect(
      repo.upsertTeam({ dialogueId: "d1", roster: [{ name: "a", provider: "p" }, { name: "a", provider: "q" }] }),
    ).rejects.toThrow(/duplicate/);
    await expect(
      repo.upsertTeam({ dialogueId: "d1", lead: "ghost", roster: [{ name: "a", provider: "p" }] }),
    ).rejects.toThrow(/not a roster member/);
  });
});

describe("team MCP JSON-RPC core", () => {
  it("initialize and tools/list", async () => {
    const init = await mcp.handleTeamMcpPayload(rpc(1, "initialize", {}));
    expect(init.result.serverInfo.name).toBe("acp-agenter-team");
    const list = await mcp.handleTeamMcpPayload(rpc(2, "tools/list"));
    const names = list.result.tools.map((t) => t.name);
    expect(names).toEqual(["team_post", "team_inbox", "team_send", "team_status", "team_board"]);
  });

  it("tools/call without team context errors cleanly", async () => {
    const res = await mcp.handleTeamMcpPayload(rpc(3, "tools/call", { name: "team_status", arguments: {} }), {});
    expect(res.result.isError).toBe(true);
  });
});

describe("team tools", () => {
  it("post → inbox → board roundtrip with authorship", async () => {
    const team = await makeTeam();
    const ctx = { teamId: team.id, agent: "builder" };

    const post = await call(10, "team_post", { kind: "status", title: "started", body: "working on calendar" }, ctx);
    expect(post.result.isError).toBeFalsy();
    const postId = JSON.parse(post.result.content[0].text).id;

    const send = await call(11, "team_send", { to: "lead", kind: "request", body: "need api shape" }, ctx);
    const sendParsed = JSON.parse(send.result.content[0].text);
    expect(sendParsed.to).toBe("lead");

    const inbox = await call(12, "team_inbox", {}, { teamId: team.id, agent: "lead" });
    const inboxText = inbox.result.content[0].text;
    expect(inboxText).toContain("need api shape");
    expect(inboxText).toContain("builder");

    const board = await call(13, "team_board", { query: "calendar" }, ctx);
    expect(board.result.content[0].text).toContain("working on calendar");

    // Second inbox read is empty — messages were marked read.
    const again = await call(14, "team_inbox", {}, { teamId: team.id, agent: "lead" });
    expect(again.result.content[0].text).toContain("No pending");

    const status = await call(15, "team_status", {}, ctx);
    const statusParsed = JSON.parse(status.result.content[0].text);
    expect(statusParsed.you).toBe("builder");
    expect(statusParsed.members).toHaveLength(3);
    expect(statusParsed.blackboardEntries).toBeGreaterThanOrEqual(1);
    void postId;
  });

  it("broadcast reaches every member; unknown agent is rejected", async () => {
    const team = await makeTeam();
    await call(20, "team_send", { to: "all", body: "standup in 5" }, { teamId: team.id, agent: "lead" });
    for (const agent of ["builder", "reviewer"]) {
      const inbox = await call(21, "team_inbox", {}, { teamId: team.id, agent });
      expect(inbox.result.content[0].text).toContain("standup in 5");
    }
    const bad = await call(22, "team_status", {}, { teamId: team.id, agent: "intruder" });
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toContain("not a roster member");
  });

  it("provider alias resolves to member name", async () => {
    const team = await makeTeam();
    const res = await call(30, "team_post", { body: "via provider alias" }, { teamId: team.id, agent: "cursor-acp" });
    expect(res.result.isError).toBeFalsy();
    const board = await call(31, "team_board", {}, { teamId: team.id, agent: "lead" });
    expect(board.result.content[0].text).toContain("[note] builder");
  });
});
