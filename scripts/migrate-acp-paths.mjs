#!/usr/bin/env node
// Move ACP dialogues and project memory to a new repo/workspace path.
//
// Zed's Agent Panel does not keep external-agent transcripts itself: the
// dialogue list comes from acp-agenter's `session/list`, which filters the
// `acpDialogues` table by the workspace `cwd` it sends. Project memory is
// filtered by `projectMemory.projectRoot` the same way. Both store absolute
// paths, so renaming the repository directory hides every old conversation
// from the new workspace (and `session/load` then tries to spawn the child in
// a directory that no longer exists).
//
// This script rewrites those absolute paths in place.
//
// Usage (stop the acp-agenter container first — a live sql.js driver keeps the
// database in memory and would overwrite the changes):
//
//   # 1. inspect what is stored and what would change (dry run)
//   node scripts/migrate-acp-paths.mjs \
//     --db /app/data/db/data.sqlite \
//     --map /home/maxim/Projects/personal-projects/9router-max-exp=/home/maxim/Projects/personal-projects/acp-agenter-max-exp \
//     --map /home/maxim/Projects/personal-projects/9router-max=/home/maxim/Projects/personal-projects/acp-agenter-max
//
//   # 2. apply (creates <db>.bak-<timestamp> unless --no-backup)
//   node scripts/migrate-acp-paths.mjs --db ... --map ... --apply
//
// `--rewrite-data` additionally replaces the old paths inside the stored
// transcript JSON and memory text, so file links in old messages keep working.

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_DB = join(process.env.HOME || homedir(), ".acp-agenter", "db", "data.sqlite");

function parseArgs(argv) {
  const args = { db: DEFAULT_DB, maps: [], apply: false, backup: true, rewriteData: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") args.db = argv[++i];
    else if (a === "--map") args.maps.push(argv[++i]);
    else if (a === "--apply") args.apply = true;
    else if (a === "--no-backup") args.backup = false;
    else if (a === "--rewrite-data") args.rewriteData = true;
    else if (a === "--help" || a === "-h") {
      console.log("See the comment at the top of this file for usage.");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  args.maps = args.maps.map((pair) => {
    const ix = pair.indexOf("=");
    if (ix < 1 || ix === pair.length - 1) throw new Error(`--map expects old=new, got: ${pair}`);
    return [normalize(pair.slice(0, ix)), normalize(pair.slice(ix + 1))];
  });
  if (args.maps.length === 0) throw new Error("at least one --map old=new is required");
  return args;
}

function normalize(p) {
  return p.replace(/\/+$/, "");
}

// Return the new path for `value`, or null. Matches the root itself and any
// descendant (a workspace can be opened on a subdirectory of the repo).
function remap(value, maps) {
  if (typeof value !== "string" || !value) return null;
  for (const [from, to] of maps) {
    if (value === from) return to;
    if (value.startsWith(from + "/")) return to + value.slice(from.length);
  }
  return null;
}

function rewriteText(value, maps) {
  let out = value;
  for (const [from, to] of maps) out = out.split(from).join(to);
  return out === value ? null : out;
}

function countByCwd(db, table, column) {
  return db.prepare(`SELECT ${column} AS path, COUNT(*) AS n FROM ${table} GROUP BY ${column} ORDER BY n DESC`).all();
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!existsSync(args.db)) {
    console.error(`database not found: ${args.db}`);
    process.exit(1);
  }
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(args.db + suffix)) {
      console.warn(`warning: ${args.db}${suffix} exists — stop the acp-agenter container before applying.`);
      break;
    }
  }

  const db = new DatabaseSync(args.db);

  console.log(`\n== acpDialogues.cwd ==`);
  const cwds = countByCwd(db, "acpDialogues", "cwd");
  if (cwds.length === 0) console.log("  (empty)");
  for (const row of cwds) {
    const next = remap(row.path, args.maps);
    console.log(`  ${row.n.toString().padStart(4)}  ${row.path ?? "(null)"}${next ? `  ->  ${next}` : ""}`);
  }

  console.log(`\n== projectMemory.projectRoot ==`);
  const roots = countByCwd(db, "projectMemory", "projectRoot");
  if (roots.length === 0) console.log("  (empty)");
  for (const row of roots) {
    const next = remap(row.path, args.maps);
    console.log(`  ${row.n.toString().padStart(4)}  ${row.path ?? "(null)"}${next ? `  ->  ${next}` : ""}`);
  }

  const dialogues = db.prepare("SELECT id, cwd, data FROM acpDialogues").all();
  const memory = db.prepare("SELECT id, projectRoot, title, content FROM projectMemory").all();

  const dialogueUpdates = [];
  for (const row of dialogues) {
    const cwd = remap(row.cwd, args.maps);
    let data = null;
    if (args.rewriteData && typeof row.data === "string") data = rewriteText(row.data, args.maps);
    if (cwd !== null || data !== null) dialogueUpdates.push({ id: row.id, cwd: cwd ?? row.cwd, data: data ?? row.data });
  }

  const memoryUpdates = [];
  for (const row of memory) {
    const root = remap(row.projectRoot, args.maps);
    let content = null;
    if (args.rewriteData && typeof row.content === "string") content = rewriteText(row.content, args.maps);
    if (root !== null || content !== null) {
      memoryUpdates.push({
        id: row.id,
        root: root ?? row.projectRoot,
        title: row.title,
        content: content ?? row.content,
      });
    }
  }

  console.log(`\nrows to update: ${dialogueUpdates.length} dialogue(s), ${memoryUpdates.length} memory row(s)`);
  if (!args.apply) {
    console.log("\nDry run. Re-run with --apply to write the changes.");
    return;
  }

  if (args.backup) {
    const backup = `${args.db}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(args.db, backup);
    console.log(`backup: ${backup}`);
  }

  const updateDialogue = db.prepare("UPDATE acpDialogues SET cwd = ?, data = ? WHERE id = ?");
  const updateMemory = db.prepare("UPDATE projectMemory SET projectRoot = ?, content = ? WHERE id = ?");

  // projectMemoryFts is maintained by hand in projectMemoryRepo (no triggers),
  // so a raw update of projectMemory would leave the search index stale.
  const hasFts = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'projectMemoryFts'")
    .get();
  const deleteFts = hasFts ? db.prepare("DELETE FROM projectMemoryFts WHERE rowid = ?") : null;
  const insertFts = hasFts
    ? db.prepare("INSERT INTO projectMemoryFts(rowid, project_root, title, content) VALUES (?, ?, ?, ?)")
    : null;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of dialogueUpdates) updateDialogue.run(row.cwd, row.data, row.id);
    for (const row of memoryUpdates) {
      updateMemory.run(row.root, row.content, row.id);
      if (insertFts) {
        deleteFts.run(row.id);
        insertFts.run(row.id, row.root, row.title ?? "", row.content);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  console.log("done.");
}

main();
