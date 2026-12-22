// Web dialogue viewer data layer: summaries, filtering, project list and
// legacy transcript fallback. Temp DATA_DIR, fictional data only.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-dialogues-"));

let repo, setUpdatedAt;

beforeAll(async () => {
  repo = await import("../../src/lib/db/repos/acpDialoguesRepo.js");
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  const db = await getAdapter();
  setUpdatedAt = (id, updatedAt) => db.run("UPDATE acpDialogues SET updatedAt = ? WHERE id = ?", [updatedAt, id]);

  await repo.upsertAcpDialogue({
    id: "d-alpha",
    cwd: "/work/alpha",
    provider: "codex-acp",
    currentModel: "codex-acp/default",
    history: [
      { role: "user", text: "Add mobile view for dialogues" },
      { role: "assistant", text: "Done: responsive dialogue list" },
    ],
    historyDropped: 2,
    executionMode: "development",
    skillId: "review",
  });
  await repo.upsertAcpDialogue({
    id: "d-beta",
    cwd: "/work/beta",
    provider: "koda-acp",
    currentModel: "koda/default",
    history: [
      { role: "user", text: "Fix parser bug" },
      { role: "assistant", text: "Parser fixed" },
    ],
  });
  await repo.upsertAcpDialogue({
    id: "d-legacy",
    cwd: "/work/alpha",
    provider: "opencode-acp",
    currentModel: "opencode/big",
    history: [],
    transcript: [
      { type: "agent_message_chunk", content: "legacy " },
      { type: "agent_message_chunk", content: "reply" },
    ],
  });
  await repo.upsertAcpDialogue({
    id: "d-empty",
    cwd: "/work/beta",
    provider: null,
    currentModel: null,
  });

  setUpdatedAt("d-beta", "2026-01-02T00:00:00.000Z");
  setUpdatedAt("d-legacy", "2026-01-03T00:00:00.000Z");
  setUpdatedAt("d-empty", "2026-01-01T00:00:00.000Z");
  setUpdatedAt("d-alpha", "2026-01-04T00:00:00.000Z");
});

describe("dialogue summaries for web UI", () => {
  it("returns ordered cards without raw transcript/history blobs", async () => {
    const { total, dialogues } = await repo.getAcpDialogueSummaries();
    expect(total).toBe(4);
    expect(dialogues.map((d) => d.id)).toEqual(["d-alpha", "d-legacy", "d-beta", "d-empty"]);
    const first = dialogues[0];
    expect(first.title).toBe("Add mobile view for dialogues");
    expect(first.preview).toBe("Done: responsive dialogue list");
    expect(first.lastRole).toBe("assistant");
    expect(first.messageCount).toBe(2);
    expect(first.historyDropped).toBe(2);
    expect(first.skillId).toBe("review");
    expect(first).not.toHaveProperty("history");
    expect(first).not.toHaveProperty("transcript");
    expect(first).not.toHaveProperty("data");
  });

  it("folds legacy transcript chunks into a readable assistant message", async () => {
    const { dialogues } = await repo.getAcpDialogueSummaries({ cwd: "/work/alpha" });
    const legacy = dialogues.find((d) => d.id === "d-legacy");
    expect(legacy.title).toBe("legacy reply");
    expect(legacy.preview).toBe("legacy reply");
    expect(legacy.messageCount).toBe(1);
    const empty = (await repo.getAcpDialogueSummaries({ cwd: "/work/beta" })).dialogues.find((d) => d.id === "d-empty");
    expect(empty.title).toBe("(empty dialogue)");
    expect(empty.messageCount).toBe(0);
  });

  it("filters by cwd and full-text query, and paginates", async () => {
    expect((await repo.getAcpDialogueSummaries({ cwd: "/work/beta" })).dialogues.map((d) => d.id))
      .toEqual(["d-beta", "d-empty"]);
    expect((await repo.getAcpDialogueSummaries({ q: "parser bug" })).dialogues.map((d) => d.id))
      .toEqual(["d-beta"]);
    expect((await repo.getAcpDialogueSummaries({ q: "responsive" })).dialogues.map((d) => d.id))
      .toEqual(["d-alpha"]);
    expect((await repo.getAcpDialogueSummaries({ q: "legacy reply" })).dialogues.map((d) => d.id))
      .toEqual(["d-legacy"]);

    const page = await repo.getAcpDialogueSummaries({ limit: 2, offset: 1 });
    expect(page.total).toBe(4);
    expect(page.dialogues.map((d) => d.id)).toEqual(["d-legacy", "d-beta"]);
  });

  it("lists projects with counts ordered by latest activity", async () => {
    const projects = await repo.getAcpDialogueProjects();
    expect(projects).toEqual([
      { cwd: "/work/alpha", count: 2, latestUpdatedAt: "2026-01-04T00:00:00.000Z" },
      { cwd: "/work/beta", count: 2, latestUpdatedAt: "2026-01-02T00:00:00.000Z" },
    ]);
  });

  it("loads one dialogue and normalizes its messages", async () => {
    const full = await repo.getAcpDialogueById("d-alpha");
    expect(full.history).toHaveLength(2);
    expect(repo.normalizeDialogueMessages(full)).toEqual([
      { role: "user", text: "Add mobile view for dialogues", agent: null },
      { role: "assistant", text: "Done: responsive dialogue list", agent: null },
    ]);
    const empty = await repo.getAcpDialogueById("d-empty");
    expect(repo.normalizeDialogueMessages(empty)).toEqual([]);
    expect(await repo.getAcpDialogueById("missing")).toBeNull();
  });

  it("marks stale/unregistered provider ids instead of throwing", async () => {
    const { getDialogueProviderInfo, getHostAcpAgents } = await import("../../src/lib/acpDialogueInfo.js");
    const info = getDialogueProviderInfo("fourth-acp");
    expect(info).toMatchObject({
      id: "fourth-acp",
      label: "fourth-acp",
      registered: false,
      isAcp: false,
      installed: null,
    });
    expect(Array.isArray(getHostAcpAgents())).toBe(true);
  });

  it("round-trips parallel skill slots through a team-mode toggle", async () => {
    await repo.upsertAcpDialogue({
      id: "d-slots",
      cwd: "/work/alpha",
      history: [{ role: "user", text: "keep me" }],
      skillIds: ["review", "memory", ""],
    });
    expect((await repo.getAcpDialogueById("d-slots")).skillIds).toEqual(["review", "memory", ""]);

    const on = await repo.setAcpDialogueTeamMode("d-slots", true);
    expect(on.teamMode).toBe(true);
    // The narrow toggle must not drop the rest of the data blob.
    expect(on.skillIds).toEqual(["review", "memory", ""]);
    expect(on.history).toHaveLength(1);

    const off = await repo.setAcpDialogueTeamMode("d-slots", false);
    expect(off.teamMode).toBe(false);
    expect(off.skillIds).toEqual(["review", "memory", ""]);
    expect(await repo.setAcpDialogueTeamMode("missing", true)).toBeNull();
  });
});
