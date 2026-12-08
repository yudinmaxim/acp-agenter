// Project scanner (phase C2.5): a cheap, deterministic map of a workspace,
// kept as a `kind=structure` memory card.
//
// The map is factual, not interpretive: which manifests exist, what the stack
// and package manager look like, which top-level directories hold the code,
// and where the entry points are. An agent that lands in an unfamiliar repo
// reads this card from the digest before running any search or build.
//
// Scanning is bounded (depth-aware file counts, ignored build dirs, caps on
// every list) so it stays a fast local FS walk; it never reads source files
// beyond manifests/README and never executes anything.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addMemory, listMemory } from "../db/repos/projectMemoryRepo.js";
import { redactSecrets } from "../secretRedaction.js";

export const STRUCTURE_SOURCE = "scanner";
export const STRUCTURE_SOURCE_REF_PREFIX = "scanner:structure:";
export const DEFAULT_SCAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Per-project mirror of the structure card. The DB stays the source of truth;
// the mirror lets a wiped/rebuilt DATA_DIR restore the card without re-walking
// the tree. It lives under a dot-dir so it never shows up in the map itself.
const MIRROR_DIR = ".acp-agenter";
const MIRROR_FILE = "project-structure.json";
const MIRROR_VERSION = 1;

const IGNORED_DIRS = new Set([
  "node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
  "dist", "build", "out", "coverage", "vendor", "__pycache__", ".venv", "venv",
  "target", ".idea", ".vscode", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  MIRROR_DIR,
]);

const ARCHIVE_DIRS = new Set(["dist", "build", "out", "coverage"]);

// Files whose mtime/size decide whether the map is stale. Deep source edits
// do not trigger a rescan; the daily maxAge does. That keeps signature
// computation to a handful of stats.
const SIGNATURE_FILES = Object.freeze([
  "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
  "bun.lockb", "bun.lock", "composer.json", "composer.lock", "pyproject.toml",
  "requirements.txt", "go.mod", "Cargo.toml", "README.md", "tsconfig.json",
  "next.config.js", "next.config.mjs", "vite.config.js", "vite.config.ts",
  "Dockerfile", "docker-compose.yml", "compose.yaml",
]);

const ENTRY_CANDIDATES = Object.freeze([
  "src", "app", "pages", "open-sse", "lib", "cmd", "pkg", "custom-server.js",
  "server.js", "cli.js", "index.js", "main.py", "manage.py", "main.go", "main.rs",
]);

const MAX_TOP_LEVEL = 10;
const MAX_NOTABLE = 3;
const MAX_README = 360;
const MAX_CONTENT = 1500;
const MAX_SCRIPTS = 12;
const FILE_BUDGET = 30000;

function safeStat(file) {
  try { return statSync(file); } catch { return null; }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function readHead(file, bytes = 4096) {
  try {
    return readFileSync(file, "utf8").slice(0, bytes);
  } catch {
    return "";
  }
}

function sortedEntries(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => !IGNORED_DIRS.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// Count files below a directory while stopping at generated trees. The budget
// is shared across the whole scan so a monorepo with hundreds of thousands of
// files still returns quickly.
function countFiles(dir, budget) {
  let count = 0;
  const stack = [dir];
  while (stack.length && budget.left > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (budget.left <= 0) break;
      if (entry.isDirectory()) {
        budget.left -= 1;
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        budget.left -= 1;
        count += 1;
      }
    }
  }
  return count;
}

function notableChildren(dir) {
  const names = sortedEntries(dir)
    .filter((entry) => entry.name !== ".github")
    .slice(0, MAX_NOTABLE)
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  return names;
}

function packageManager(root, pkg) {
  if (!pkg) return null;
  if (existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (existsSync(path.join(root, "bun.lockb")) || existsSync(path.join(root, "bun.lock"))) return "bun";
  if (existsSync(path.join(root, "package-lock.json"))) return "npm";
  return "npm";
}

function detectStack(root, pkg) {
  const stack = [];
  const deps = pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {};
  const has = (name) => Boolean(deps[name]);

  if (pkg) stack.push("Node.js");
  if (has("next")) stack.push("Next.js");
  if (has("nuxt")) stack.push("Nuxt");
  if (!has("next") && !has("nuxt") && has("react")) stack.push("React");
  if (has("vue")) stack.push("Vue");
  if (has("svelte")) stack.push("Svelte");
  if (has("vite")) stack.push("Vite");
  if (has("nestjs")) stack.push("NestJS");
  if (has("express")) stack.push("Express");
  if (has("fastify")) stack.push("Fastify");

  const composer = readJson(path.join(root, "composer.json"));
  if (composer) {
    const req = { ...composer.require, ...composer["require-dev"] };
    stack.push("PHP");
    if (req?.["laravel/framework"]) stack.push("Laravel");
    if (req?.["symfony/framework-bundle"]) stack.push("Symfony");
  }

  const pyproject = readHead(path.join(root, "pyproject.toml"), 8000).toLowerCase();
  const requirements = readHead(path.join(root, "requirements.txt"), 4000).toLowerCase();
  const pythonText = `${pyproject}\n${requirements}`;
  if (pyproject || requirements) {
    stack.push("Python");
    if (/fastapi/.test(pythonText)) stack.push("FastAPI");
    if (/django/.test(pythonText)) stack.push("Django");
    if (/flask/.test(pythonText)) stack.push("Flask");
  }

  const goMod = readHead(path.join(root, "go.mod"), 2000);
  if (goMod) stack.push("Go");

  const cargo = readHead(path.join(root, "Cargo.toml"), 2000);
  if (cargo) stack.push("Rust");

  return [...new Set(stack)].slice(0, 6);
}

function detectTestRunner(root, pkg) {
  const deps = pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {};
  if (deps.vitest) return "vitest";
  if (deps.jest) return "jest";
  if (deps.mocha) return "mocha";
  const composer = readJson(path.join(root, "composer.json"));
  if (composer?.["require-dev"]?.phpunit || composer?.["require-dev"]?.["pestphp/pest"]) {
    return composer["require-dev"]["pestphp/pest"] ? "pest" : "phpunit";
  }
  if (existsSync(path.join(root, "pytest.ini")) || readHead(path.join(root, "pyproject.toml"), 8000).includes("[tool.pytest")) {
    return "pytest";
  }
  return null;
}

function detectManifests(root) {
  const found = [];
  for (const name of SIGNATURE_FILES) {
    if (existsSync(path.join(root, name))) found.push(name);
  }
  return found.slice(0, 10);
}

function detectEntryPoints(root, pkg) {
  const entries = new Set();
  const main = pkg && typeof pkg.main === "string" ? pkg.main.replace(/^\.\//, "") : null;
  if (main) entries.add(main);
  if (pkg?.bin) {
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin || {});
    for (const value of bins.slice(0, 3)) {
      if (typeof value === "string") entries.add(value.replace(/^\.\//, ""));
    }
  }
  for (const candidate of ENTRY_CANDIDATES) {
    if (existsSync(path.join(root, candidate))) entries.add(candidate);
  }
  return [...entries].slice(0, 8);
}

function detectWorkspaces(root, pkg) {
  const declared = pkg?.workspaces;
  if (Array.isArray(declared)) {
    return declared.filter((value) => typeof value === "string").slice(0, 8);
  }
  if (declared && Array.isArray(declared.packages)) {
    return declared.packages.filter((value) => typeof value === "string").slice(0, 8);
  }
  const pnpm = readHead(path.join(root, "pnpm-workspace.yaml"), 4000);
  if (pnpm) {
    const globs = [];
    for (const line of pnpm.split("\n")) {
      const match = line.match(/^\s*-\s*['"]?([^'"]+)['"]?\s*$/);
      if (match) globs.push(match[1].trim());
    }
    if (globs.length) return globs.slice(0, 8);
  }
  return [];
}

function summarizeReadme(root, pkg) {
  const name = ["README.md", "README.MD", "readme.md", "README.rst"].find((file) => existsSync(path.join(root, file)));
  if (!name) {
    return typeof pkg?.description === "string" ? pkg.description.slice(0, MAX_README) : "";
  }
  const head = readHead(path.join(root, name), 6000);
  // No heading pre-skip: `#`-led parts are filtered below anyway, and READMEs
  // routinely indent their title inside HTML/markdown wrappers.
  // A paragraph that is really a shell snippet (every line starts with a
  // command or a fence) tells the agent nothing — skip it for real prose.
  const COMMAND_LINE = /^\s*(```|\$|sudo\s|export\s|[A-Z_][A-Z0-9_]*=|npm\s|npx\s|docker\s|git\s|cd\s|curl\s|wget\s|pip3?\s|apt(-get)?\s|brew\s|chmod\s|chown\s|mkdir\s|tar\s|unzip\s|rsync\s|python3?\s|node\s)/;
  const isProse = (part) => !part.split("\n").some((line) => COMMAND_LINE.test(line));
  const paragraph = head
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .find((part) => part && /\p{L}/u.test(part) && !part.startsWith("#") && !part.startsWith("!") && !part.startsWith("[!") && !part.startsWith("<") && isProse(part));
  if (!paragraph) {
    return typeof pkg?.description === "string" ? pkg.description.slice(0, MAX_README) : "";
  }
  return paragraph.replace(/\s+/g, " ").slice(0, MAX_README);
}

function countWorkflows(root) {
  const dir = path.join(root, ".github", "workflows");
  try {
    return readdirSync(dir).filter((file) => /\.ya?ml$/i.test(file)).length;
  } catch {
    return 0;
  }
}

function detectDocker(root) {
  return ["Dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yaml"]
    .filter((file) => existsSync(path.join(root, file)))
    .slice(0, 4);
}

// Code-bearing dirs are the ones an agent looks for first; everything else
// follows by size so a cap never hides `src/` behind alphabetically-earlier
// asset/doc dirs.
const PRIORITY_DIRS = ["src", "app", "lib", "packages", "server", "client", "web", "api", "tests", "test", "e2e", "__tests__"];

function buildTopLevel(root, budget) {
  const dirs = [];
  for (const entry of sortedEntries(root)) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    if (ARCHIVE_DIRS.has(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const files = countFiles(dir, budget);
    if (!files) continue;
    dirs.push({ name: entry.name, files, notable: notableChildren(dir) });
  }
  const rank = (dir) => {
    const idx = PRIORITY_DIRS.indexOf(dir.name);
    return idx === -1 ? PRIORITY_DIRS.length : idx;
  };
  dirs.sort((a, b) => rank(a) - rank(b) || b.files - a.files || a.name.localeCompare(b.name));
  return dirs.slice(0, MAX_TOP_LEVEL);
}

function buildSignature(root) {
  const parts = sortedEntries(root).map((entry) => entry.name);
  for (const name of SIGNATURE_FILES) {
    const stat = safeStat(path.join(root, name));
    if (stat) parts.push(`${name}:${stat.size}:${stat.mtimeMs}`);
  }
  return createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);
}

function buildContent(info) {
  const lines = [`Project: ${info.name}`];
  if (info.stack.length) lines.push(`Stack: ${info.stack.join(", ")}${info.testRunner ? `; tests: ${info.testRunner}` : ""}`);
  if (info.packageManager) lines.push(`Package manager: ${info.packageManager}`);
  if (info.manifests.length) lines.push(`Manifests: ${info.manifests.join(", ")}`);
  if (info.scripts.length) lines.push(`Scripts: ${info.scripts.join(", ")}`);
  if (info.entryPoints.length) lines.push(`Entry points: ${info.entryPoints.join(", ")}`);
  if (info.workspaces.length) lines.push(`Workspaces: ${info.workspaces.join(", ")}`);
  if (info.topLevel.length) {
    lines.push("Top level:");
    for (const dir of info.topLevel) {
      const notable = dir.notable.length ? `: ${dir.notable.join(", ")}` : "";
      lines.push(`- ${dir.name}/ (${dir.files} file${dir.files === 1 ? "" : "s"})${notable}`);
    }
  }
  if (info.readme) lines.push(`README: ${info.readme}`);
  if (info.docker.length) lines.push(`Docker: ${info.docker.join(", ")}`);
  if (info.ci) lines.push(`CI: ${info.ci} workflow(s)`);
  return lines.join("\n").slice(0, MAX_CONTENT);
}

/**
 * Build a structure map for `projectRoot`. Returns null when the root is not
 * a readable directory. Pure (no DB) so it can be reused by a dashboard
 * preview without touching memory.
 */
export function scanProject(projectRoot) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) return null;
  const root = path.resolve(projectRoot);
  if (root === path.parse(root).root) return null;
  const stat = safeStat(root);
  if (!stat?.isDirectory()) return null;

  const pkg = readJson(path.join(root, "package.json"));
  const name = (typeof pkg?.name === "string" && pkg.name.trim()) || path.basename(root);
  const scripts = pkg && typeof pkg.scripts === "object"
    ? Object.keys(pkg.scripts).slice(0, MAX_SCRIPTS)
    : [];
  const budget = { left: FILE_BUDGET };

  const info = {
    name,
    stack: detectStack(root, pkg),
    testRunner: detectTestRunner(root, pkg),
    packageManager: packageManager(root, pkg),
    manifests: detectManifests(root),
    scripts,
    entryPoints: detectEntryPoints(root, pkg),
    workspaces: detectWorkspaces(root, pkg),
    topLevel: buildTopLevel(root, budget),
    readme: summarizeReadme(root, pkg),
    docker: detectDocker(root),
    ci: countWorkflows(root),
  };

  return {
    title: `Structure: ${name}`,
    content: buildContent(info),
    meta: {
      scanner: "v1",
      root,
      stack: info.stack,
      testRunner: info.testRunner,
      packageManager: info.packageManager,
      manifests: info.manifests,
      scripts: info.scripts,
      entryPoints: info.entryPoints,
      workspaces: info.workspaces,
      topLevel: info.topLevel,
      docker: info.docker,
      ciWorkflows: info.ci,
    },
  };
}

function mirrorPath(root) {
  return path.join(root, MIRROR_DIR, MIRROR_FILE);
}

function readMirror(root) {
  const data = readJson(mirrorPath(root));
  if (!data || data.version !== MIRROR_VERSION) return null;
  if (typeof data.content !== "string" || !data.content.trim()) return null;
  if (!data.meta || typeof data.meta !== "object") return null;
  return data;
}

// Best-effort: a read-only or exotic project root must never break scanning.
function writeMirror(root, { signature, scannedAt, title, content, meta }) {
  try {
    let cleanMeta = meta;
    try {
      cleanMeta = JSON.parse(redactSecrets(JSON.stringify(meta ?? null)));
    } catch { /* keep meta as-is */ }
    const payload = {
      version: MIRROR_VERSION,
      root,
      signature,
      scannedAt,
      title: redactSecrets(title || ""),
      content: redactSecrets(content),
      meta: cleanMeta,
    };
    const file = mirrorPath(root);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch { /* mirror is a cache — never fail the scan over it */ }
}

/**
 * Keep exactly one scanner-owned structure card per project root.
 *
 * - one card, upserted by `sourceRef` — user-authored structure cards are
 *   never touched;
 * - the card is rewritten only when the top-level signature changed or it is
 *   older than `maxAgeMs` (or `force`), so a normal session costs a few stats;
 * - when the DB card is missing/stale but `<root>/.acp-agenter/project-structure.json`
 *   still matches the current signature and TTL, the card is restored from the
 *   mirror without walking the tree;
 * - every produced card is mirrored back into the project;
 * - returns `{ scanned, restored, changed, card }` or null when unusable.
 */
export async function ensureStructureMemory({
  projectRoot,
  maxAgeMs = DEFAULT_SCAN_MAX_AGE_MS,
  force = false,
} = {}) {
  if (!projectRoot) return null;
  const root = path.resolve(projectRoot);
  const stat = safeStat(root);
  if (!stat?.isDirectory()) return null;

  const signature = buildSignature(root);
  const sourceRef = `${STRUCTURE_SOURCE_REF_PREFIX}${projectRoot}`;
  const existing = (await listMemory({ projectRoot, scope: "project", kind: "structure", limit: 50 }))
    .find((row) => row.sourceRef === sourceRef) || null;

  const scannedAt = existing?.meta?.scannedAt ? Date.parse(existing.meta.scannedAt) : NaN;
  const age = Number.isFinite(scannedAt) ? Date.now() - scannedAt : Infinity;
  const fresh = Boolean(existing) && existing.meta?.signature === signature && age < maxAgeMs;
  if (fresh && !force) {
    writeMirror(root, {
      signature,
      scannedAt: existing.meta?.scannedAt || new Date().toISOString(),
      title: existing.title,
      content: existing.content,
      meta: existing.meta,
    });
    return { scanned: false, changed: false, card: existing };
  }

  if (!force) {
    const mirror = readMirror(root);
    const mirrorAt = mirror?.scannedAt ? Date.parse(mirror.scannedAt) : NaN;
    const mirrorFresh = Boolean(mirror)
      && mirror.signature === signature
      && Number.isFinite(mirrorAt)
      && Date.now() - mirrorAt < maxAgeMs;
    if (mirrorFresh) {
      const meta = { ...mirror.meta, signature, scannedAt: mirror.scannedAt };
      const { id } = await addMemory({
        projectRoot,
        scope: "project",
        kind: "structure",
        title: mirror.title,
        content: mirror.content,
        meta,
        source: STRUCTURE_SOURCE,
        sourceRef,
        revision: (existing?.revision || 0) + 1,
      });
      return {
        scanned: false,
        restored: true,
        changed: !existing || existing.meta?.signature !== signature,
        card: { id, title: mirror.title, content: mirror.content, meta },
      };
    }
  }

  const map = scanProject(projectRoot);
  if (!map) return null;

  const meta = { ...map.meta, signature, scannedAt: new Date().toISOString() };
  // Mirror before the DB write: if the DB is what broke, the cache still lands.
  writeMirror(root, { signature, scannedAt: meta.scannedAt, title: map.title, content: map.content, meta });
  const { id } = await addMemory({
    projectRoot,
    scope: "project",
    kind: "structure",
    title: map.title,
    content: map.content,
    meta,
    source: STRUCTURE_SOURCE,
    sourceRef,
    revision: (existing?.revision || 0) + 1,
  });

  return {
    scanned: true,
    restored: false,
    changed: !existing || existing.meta?.signature !== signature,
    card: { id, title: map.title, content: map.content, meta },
  };
}
