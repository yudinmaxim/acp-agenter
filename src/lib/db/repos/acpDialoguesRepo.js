import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

function rowToDialogue(row) {
  if (!row) return null;
  return {
    ...parseJson(row.data, {}),
    id: row.id,
    cwd: row.cwd,
    provider: row.provider,
    currentModel: row.currentModel,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function chunkText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

/**
 * Conversation messages for the web viewer. Prefer the compact `history`
 * (user + assistant). Legacy dialogues that predate history carry only the
 * shadow transcript, so fold its assistant chunks into one message instead of
 * showing an empty page.
 */
export function normalizeDialogueMessages(dialogue) {
  const history = Array.isArray(dialogue?.history) ? dialogue.history : [];
  const fromHistory = history
    .map((entry) => ({
      role: entry?.role === "user" ? "user" : "assistant",
      text: chunkText(entry?.text ?? entry?.content),
      // Team orchestration tags assistant entries with the member name;
      // single-agent dialogues simply have no agent field.
      agent: typeof entry?.agent === "string" && entry.agent ? entry.agent : null,
    }))
    .filter((message) => message.text.trim());
  if (fromHistory.length) return fromHistory;

  const transcript = Array.isArray(dialogue?.transcript) ? dialogue.transcript : [];
  const assistant = transcript
    .map((entry) => {
      const kind = entry?.sessionUpdate || entry?.type;
      if (kind !== "agent_message_chunk" && kind !== "agent_message") return "";
      return chunkText(entry?.content);
    })
    .join("");
  if (assistant.trim()) return [{ role: "assistant", text: assistant.trim() }];
  return [];
}

function collapseWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function excerpt(value, max) {
  const text = collapseWhitespace(value);
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

function summarizeDialogue(row) {
  const data = parseJson(row.data, {});
  const messages = normalizeDialogueMessages(data);
  const firstUser = messages.find((m) => m.role === "user");
  const first = firstUser || messages[0];
  const last = messages[messages.length - 1];
  const searchText = [
    row.cwd,
    row.provider,
    row.currentModel,
    ...messages.map((m) => m.text),
  ].filter(Boolean).join("\n").toLowerCase();
  return {
    summary: {
      id: row.id,
      cwd: row.cwd,
      provider: row.provider,
      currentModel: row.currentModel,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      title: excerpt(first?.text, 96) || "(empty dialogue)",
      preview: excerpt(last?.text, 180),
      lastRole: last?.role || null,
      messageCount: messages.length,
      historyDropped: data.historyDropped || 0,
      skillId: data.skillId || "none",
      executionMode: data.executionMode || "development",
    },
    searchText,
  };
}

/** Distinct project folders that own ACP dialogues, newest first. */
export async function getAcpDialogueProjects() {
  const db = await getAdapter();
  return db.all(
    `SELECT cwd, COUNT(*) AS count, MAX(updatedAt) AS latestUpdatedAt
     FROM acpDialogues
     GROUP BY cwd
     ORDER BY latestUpdatedAt DESC`,
  ).map((row) => ({
    cwd: row.cwd || "",
    count: Number(row.count) || 0,
    latestUpdatedAt: row.latestUpdatedAt,
  }));
}

/**
 * Lightweight dialogue cards for the web list. The full `data` blob is parsed
 * on the server (it holds transcript/history) but never shipped to the browser;
 * only the derived title/preview/count leave SQLite.
 */
export async function getAcpDialogueSummaries({
  cwd = null,
  q = "",
  limit = 100,
  offset = 0,
} = {}) {
  const db = await getAdapter();
  const rows = cwd
    ? db.all("SELECT id, cwd, provider, currentModel, data, createdAt, updatedAt FROM acpDialogues WHERE cwd = ? ORDER BY updatedAt DESC", [cwd])
    : db.all("SELECT id, cwd, provider, currentModel, data, createdAt, updatedAt FROM acpDialogues ORDER BY updatedAt DESC");
  const needle = collapseWhitespace(q).toLowerCase();
  const matched = [];
  for (const row of rows) {
    const { summary, searchText } = summarizeDialogue(row);
    if (needle && !searchText.includes(needle)) continue;
    matched.push(summary);
  }
  const lim = Math.min(Math.max(1, Number(limit) || 100), 500);
  const off = Math.max(0, Number(offset) || 0);
  return {
    total: matched.length,
    dialogues: matched.slice(off, off + lim),
  };
}

export async function getAcpDialogueById(id) {
  const db = await getAdapter();
  return rowToDialogue(db.get("SELECT * FROM acpDialogues WHERE id = ?", [id]));
}

export async function getAcpDialogues({ cwd } = {}) {
  const db = await getAdapter();
  const rows = cwd
    ? db.all("SELECT * FROM acpDialogues WHERE cwd = ? ORDER BY updatedAt DESC", [cwd])
    : db.all("SELECT * FROM acpDialogues ORDER BY updatedAt DESC");
  return rows.map(rowToDialogue);
}

export async function upsertAcpDialogue(dialogue) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const existing = db.get("SELECT createdAt FROM acpDialogues WHERE id = ?", [dialogue.id]);
  const row = {
    id: dialogue.id,
    cwd: dialogue.cwd || null,
    provider: dialogue.provider || null,
    currentModel: dialogue.currentModel || null,
    data: stringifyJson({
      transcript: dialogue.transcript || [],
      childSessions: dialogue.childSessions || {},
      history: dialogue.history || [],
      historyDropped: dialogue.historyDropped || 0,
      skillId: dialogue.skillId || "none",
      appliedSkills: dialogue.appliedSkills || [],
      executionMode: dialogue.executionMode || "development",
      // Parallel skill slots live only in this blob (there is no column), so
      // every writer must round-trip it or a restart drops slots 2/3.
      ...(Array.isArray(dialogue.skillIds) ? { skillIds: dialogue.skillIds } : {}),
      // Tri-state team switch: undefined = legacy (team runs when a roster
      // exists), true = forced on, false = forced off. Only persisted when
      // explicitly set so older writers cannot silently flip the mode.
      ...(dialogue.teamMode !== undefined ? { teamMode: dialogue.teamMode === true } : {}),
    }),
    createdAt: existing?.createdAt || dialogue.createdAt || now,
    updatedAt: now,
  };
  db.run(`INSERT INTO acpDialogues(id, cwd, provider, currentModel, data, createdAt, updatedAt)
    VALUES(?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cwd=excluded.cwd, provider=excluded.provider,
    currentModel=excluded.currentModel, data=excluded.data, updatedAt=excluded.updatedAt`,
  [row.id, row.cwd, row.provider, row.currentModel, row.data, row.createdAt, row.updatedAt]);
  return rowToDialogue(db.get("SELECT * FROM acpDialogues WHERE id = ?", [row.id]));
}

export async function deleteAcpDialogue(id) {
  const db = await getAdapter();
  db.run("DELETE FROM acpDialogues WHERE id = ?", [id]);
}

/**
 * Flip the per-dialogue team-mode switch. The roster itself is untouched —
 * disabling only stops prompts from routing through the team runtime.
 *
 * This is a narrow field update, not a full upsert: a prompt turn may be
 * persisting history/childSessions concurrently, and rewriting the whole
 * `data` blob from a stale read would drop that turn (or the toggle).
 */
export async function setAcpDialogueTeamMode(id, enabled) {
  const db = await getAdapter();
  return db.transaction(() => {
    const row = db.get("SELECT * FROM acpDialogues WHERE id = ?", [id]);
    if (!row) return null;
    const data = { ...parseJson(row.data, {}) };
    if (enabled === true) data.teamMode = true;
    else data.teamMode = false;
    db.run(
      "UPDATE acpDialogues SET data = ?, updatedAt = ? WHERE id = ?",
      [stringifyJson(data), new Date().toISOString(), id],
    );
    return rowToDialogue(db.get("SELECT * FROM acpDialogues WHERE id = ?", [id]));
  });
}
