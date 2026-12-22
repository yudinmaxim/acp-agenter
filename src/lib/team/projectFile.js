// Project-file team config — a dialogue without a roster checks out
// `.acp-agenter/team.json` in its working directory (searched upward to
// the git root) and seeds the team from it. DB wins once a team exists:
// UI edits are never silently overwritten; "resync" is an explicit action.
//
// File shape:
//   {
//     "name": "my-team",            // optional, default "team"
//     "lead": "lead",               // optional member name
//     "roster": [
//       { "name": "lead", "provider": "codex-acp", "model": "gpt-5",
//         "rolePrompt": "...", "allowedPaths": ["src/"] }
//     ]
//   }
//
// The file commits with the project, so a team travels with the repo.
// It holds provider ids only — never credentials.

import fs from "node:fs";
import path from "node:path";
import { getTeamByDialogueId, upsertTeam } from "../db/repos/teamRepo.js";

export const TEAM_FILE_RELPATH = path.join(".acp-agenter", "team.json");
const MAX_FILE_BYTES = 64 * 1024;

/**
 * Walk up from `cwd` looking for `.acp-agenter/team.json`, stopping after
 * the directory that contains `.git` (project root) or at the filesystem
 * root. Returns the absolute file path or null.
 */
export function findTeamFile(cwd) {
  const start = String(cwd || "").trim();
  // An empty cwd must not fall back to process.cwd(): that would seed a
  // dialogue from whatever team file happens to sit above the app itself.
  if (!start) return null;
  let dir = path.resolve(start);
  if (!fs.existsSync(dir)) return null;
  for (;;) {
    const candidate = path.join(dir, TEAM_FILE_RELPATH);
    if (fs.existsSync(candidate)) return candidate;
    if (fs.existsSync(path.join(dir, ".git"))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Read and minimally validate the project team file. Returns
 * { path, config } or null. Shape validation is delegated to upsertTeam —
 * here we only check it parses to an object with a roster array.
 */
export function loadTeamFileConfig(cwd) {
  const filePath = findTeamFile(cwd);
  if (!filePath) return null;
  let raw;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { path: filePath, error: "team.json is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.roster)) {
    return { path: filePath, error: "team.json requires a 'roster' array" };
  }
  return {
    path: filePath,
    config: {
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      lead: parsed.lead ?? null,
      roster: parsed.roster,
    },
  };
}

/**
 * Resolve the team for a dialogue: existing DB row wins; otherwise seed
 * from the project file. Returns { team, source } where source is
 * "db" | "file" | null. File errors surface as source "file-error" with
 * the message in `error` — callers decide whether that blocks a prompt.
 */
export async function ensureTeamForDialogue({ dialogueId, cwd, log = () => {} } = {}) {
  const existing = await getTeamByDialogueId(dialogueId).catch(() => null);
  if (existing) return { team: existing, source: "db" };
  const found = loadTeamFileConfig(cwd);
  if (!found) return { team: null, source: null };
  if (found.error) {
    log("warn", `team file ${found.path}: ${found.error}`);
    return { team: null, source: "file-error", error: found.error, path: found.path };
  }
  try {
    const team = await upsertTeam({ dialogueId, ...found.config });
    log("info", `team seeded from ${found.path} for dialogue ${dialogueId}`);
    return { team, source: "file", path: found.path };
  } catch (err) {
    log("warn", `team file ${found.path} rejected: ${err?.message || err}`);
    return { team: null, source: "file-error", error: String(err?.message || err), path: found.path };
  }
}

/** Explicit resync: overwrite the dialogue's team from the project file. */
export async function resyncTeamFromFile({ dialogueId, cwd, log = () => {} } = {}) {
  const found = loadTeamFileConfig(cwd);
  if (!found) return { team: null, error: "no .acp-agenter/team.json found for this dialogue's cwd" };
  if (found.error) return { team: null, error: found.error, path: found.path };
  try {
    const team = await upsertTeam({ dialogueId, ...found.config });
    log("info", `team resynced from ${found.path} for dialogue ${dialogueId}`);
    return { team, source: "file", path: found.path };
  } catch (err) {
    return { team: null, error: String(err?.message || err), path: found.path };
  }
}
