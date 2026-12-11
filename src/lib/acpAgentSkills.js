/**
 * acpAgentSkills — skills discovery and management for the non-Codex ACP agents.
 *
 * Most agent CLIs converge on the Agent Skills standard: a directory with a
 * SKILL.md whose YAML frontmatter carries `name` + `description`. What differs
 * per agent is where they look and how a skill gets disabled:
 *
 *   koda-acp     ~/.kodacli/skills, ~/.agents/skills        → settings.json skills.disabled
 *   opencode-acp ~/.config/opencode/skills + claude/agents  → opencode.json permissions[]
 *   omp-acp      ~/.omp/agent/skills + compat providers     → skills.ignoredSkills (omp config)
 *   cursor-acp   ~/.claude/skills (global only)             → read-only
 *   devin-cli    ~/.config/devin/skills + ~/.agents/skills  → read_config_from per source
 *
 * Project-scoped skill dirs (<repo>/.opencode/skills etc.) are intentionally
 * not scanned: the provider card cannot know which workspace a session will
 * run in, so only user-global locations are reported.
 */

import fs from "fs/promises";
import path from "path";
import os from "os";
import { fileURLToPath } from "node:url";
import { execFile } from "child_process";
import { promisify } from "util";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings, updateSettings } from "@/lib/localDb";
import { SKILLS, getSkillSourceUrl, matchesSkillActivation } from "@/shared/constants/skills";

const execFileAsync = promisify(execFile);
const home = () => os.homedir();
const agentsSkills = () => path.join(home(), ".agents", "skills");

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p) {
  try {
    return JSON.parse(await fs.readFile(p, "utf-8"));
  } catch {
    return null;
  }
}

async function writeJson(p, data) {
  await fs.writeFile(p, JSON.stringify(data, null, 2) + "\n");
}

/** SKILL.md files under a skills root; depth-bounded like the agents' own scans. */
async function findSkillFiles(dir, depth = 0, out = []) {
  if (depth > 6 || out.length > 2000) return out;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await findSkillFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(full);
    }
  }
  return out;
}

/** OpenCode also accepts a loose <name>.md directly at the skills root. */
async function findLooseMarkdown(dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    meta[kv[1]] = value;
  }
  return meta;
}

async function readSkill(file) {
  try {
    return parseFrontmatter(await fs.readFile(file, "utf-8"));
  } catch {
    return {};
  }
}

/** name → skill record, scanning each {dir, source} root in order. */
async function scanRoots(roots) {
  const skills = [];
  const seen = new Set();
  for (const { dir, source } of roots) {
    if (!(await pathExists(dir))) continue;
    const files = await findSkillFiles(dir);
    for (const file of files) {
      const meta = await readSkill(file);
      const name = meta.name || path.basename(path.dirname(file));
      if (seen.has(name)) continue;
      seen.add(name);
      skills.push({ name, description: meta.description || "", path: file, source, enabled: true });
    }
  }
  return skills;
}

/* ------------------------------------------------------------------ koda */

const KODA_HOME = () => path.join(home(), ".kodacli");
const kodaSettingsPath = () => path.join(KODA_HOME(), "settings.json");

async function kodaDisabled() {
  const settings = (await readJson(kodaSettingsPath())) || {};
  const list = settings?.skills?.disabled;
  return Array.isArray(list) ? list : [];
}

async function listKodaSkills() {
  const skills = await scanRoots([
    { dir: path.join(KODA_HOME(), "skills"), source: "koda" },
    { dir: path.join(home(), ".config", "koda", "skills"), source: "koda" },
    { dir: agentsSkills(), source: "agents" },
  ]);
  const disabled = await kodaDisabled();
  for (const s of skills) s.enabled = !disabled.includes(s.name);
  return {
    providerId: "koda-acp",
    skills,
    settings: { disabledScope: "user", disabledCount: disabled.length },
  };
}

async function setKodaSkill(name, enabled) {
  const settings = (await readJson(kodaSettingsPath())) || {};
  if (!settings.skills || typeof settings.skills !== "object") settings.skills = {};
  if (!Array.isArray(settings.skills.disabled)) settings.skills.disabled = [];
  const list = settings.skills.disabled;
  const idx = list.indexOf(name);
  if (enabled && idx >= 0) list.splice(idx, 1);
  if (!enabled && idx < 0) list.push(name);
  await writeJson(kodaSettingsPath(), settings);
  return { name, enabled };
}

/* --------------------------------------------------------------- opencode */

const opencodeConfigDir = () =>
  process.env.OPENCODE_CONFIG_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "opencode");

const opencodeConfigPaths = () => [
  path.join(opencodeConfigDir(), "opencode.json"),
  path.join(opencodeConfigDir(), "opencode.jsonc"),
];

/** JSONC without a real parser: strip line/block comments outside strings is
 *  overkill — opencode.json is plain JSON; for .jsonc we try JSON.parse and
 *  report a clear error rather than corrupt the user's file. */
async function readOpencodeConfig() {
  for (const p of opencodeConfigPaths()) {
    const raw = await fs.readFile(p, "utf-8").catch(() => null);
    if (raw == null) continue;
    try {
      return { path: p, data: JSON.parse(raw) };
    } catch {
      return { path: p, data: null, parseError: true };
    }
  }
  return { path: opencodeConfigPaths()[0], data: {} };
}

const isSkillDeny = (rule, id) =>
  rule && rule.action === "skill" && rule.resource === id && rule.effect === "deny";

async function listOpencodeSkills() {
  const dir = opencodeConfigDir();
  const skills = await scanRoots([
    { dir: path.join(dir, "skills"), source: "opencode" },
    { dir: path.join(home(), ".claude", "skills"), source: "claude-compat" },
    { dir: agentsSkills(), source: "agents" },
  ]);
  // Loose markdown skills at the opencode skills root
  for (const file of await findLooseMarkdown(path.join(dir, "skills"))) {
    const meta = await readSkill(file);
    const name = meta.name || path.basename(file, ".md");
    if (skills.some((s) => s.name === name)) continue;
    skills.push({ name, description: meta.description || "", path: file, source: "opencode", enabled: true });
  }

  const { path: configPath, data, parseError } = await readOpencodeConfig();
  const rules = Array.isArray(data?.permissions) ? data.permissions : [];
  for (const s of skills) s.enabled = !rules.some((r) => isSkillDeny(r, s.name));

  return {
    providerId: "opencode-acp",
    configPath: data ? configPath : null,
    parseError: Boolean(parseError),
    skills,
  };
}

async function setOpencodeSkill(name, enabled) {
  const { path: configPath, data, parseError } = await readOpencodeConfig();
  if (parseError || data == null) {
    throw new Error(`Cannot parse ${configPath} — fix the JSONC syntax first`);
  }
  if (!Array.isArray(data.permissions)) data.permissions = [];
  // Drop every existing skill rule for this id, then re-add deny when disabling.
  // "Last match wins" semantics mean removing stale rules keeps intent clean.
  data.permissions = data.permissions.filter(
    (r) => !(r && r.action === "skill" && r.resource === name),
  );
  if (!enabled) data.permissions.push({ action: "skill", resource: name, effect: "deny" });
  if (!data.permissions.length) delete data.permissions;
  await writeJson(configPath, data);
  return { name, enabled };
}

/* ------------------------------------------------------------------- omp */

const ompAgentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(home(), ".omp", "agent");
const ompConfigPath = () => path.join(ompAgentDir(), "config.yml");

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

const matchAny = (patterns, name) =>
  (Array.isArray(patterns) ? patterns : []).some((p) => {
    if (typeof p !== "string") return false;
    if (p === name) return true;
    if (p.includes("*") || p.includes("?")) return globToRegExp(p).test(name);
    return false;
  });

async function ompConfig() {
  // config.yml is YAML; js-yaml ships transitively — keep the import lazy so a
  // missing optional dep degrades to "no overrides" instead of a crash.
  try {
    const yaml = (await import("js-yaml")).default;
    const raw = await fs.readFile(ompConfigPath(), "utf-8").catch(() => null);
    return raw ? (yaml.load(raw) || {}) : {};
  } catch {
    return {};
  }
}

async function listOmpSkills() {
  const config = await ompConfig();
  const skillsCfg = config?.skills || {};
  const ignored = Array.isArray(skillsCfg.ignoredSkills) ? skillsCfg.ignoredSkills : [];
  const included = Array.isArray(skillsCfg.includeSkills) ? skillsCfg.includeSkills : [];

  const roots = [{ dir: path.join(ompAgentDir(), "skills"), source: "omp" }];
  // Compat providers are gated by their own enable* flags in config.yml.
  if (skillsCfg.enableAgentsUser !== false) roots.push({ dir: agentsSkills(), source: "agents" });
  if (skillsCfg.enableClaudeUser) roots.push({ dir: path.join(home(), ".claude", "skills"), source: "claude-compat" });
  if (skillsCfg.enableCodexUser) roots.push({ dir: path.join(home(), ".codex", "skills"), source: "codex-compat" });

  const skills = await scanRoots(roots);
  for (const s of skills) {
    const ignoredHit = matchAny(ignored, s.name);
    const includedHit = included.length === 0 || matchAny(included, s.name);
    s.enabled = !ignoredHit && includedHit;
    if (ignoredHit) s.disabledBy = "ignoredSkills";
    else if (!includedHit) s.disabledBy = "includeSkills";
  }

  return {
    providerId: "omp-acp",
    skills,
    settings: {
      includeSkills: included,
      enableAgentsUser: skillsCfg.enableAgentsUser !== false,
      enableClaudeUser: Boolean(skillsCfg.enableClaudeUser),
      enableCodexUser: Boolean(skillsCfg.enableCodexUser),
    },
    note: included.length
      ? "skills.includeSkills is a whitelist — only matching skills load."
      : null,
  };
}

async function setOmpSkill(name, enabled) {
  const config = await ompConfig();
  const skillsCfg = config?.skills || {};
  const ignored = Array.isArray(skillsCfg.ignoredSkills) ? [...skillsCfg.ignoredSkills] : [];
  const idx = ignored.indexOf(name);
  if (enabled && idx >= 0) ignored.splice(idx, 1);
  if (!enabled && idx < 0) ignored.push(name);

  const { resolveInstalledBin } = await import("open-sse/executors/lib/acpStatus.js");
  const bin = resolveInstalledBin({ envVar: "CLI_OMP_BIN", exe: "omp", extraDirs: [path.join(home(), ".local", "bin")] });
  if (!bin) throw new Error("omp binary not found");
  await execFileAsync(bin, ["config", "set", "skills.ignoredSkills", JSON.stringify(ignored)], {
    timeout: 15000,
  });
  return { name, enabled };
}

/* ---------------------------------------------------------------- cursor */

async function listCursorSkills() {
  // Cursor has no per-skill toggle; its token lever is .cursor/rules
  // alwaysApply, which lives in each project — out of scope for a global card.
  const skills = await scanRoots([
    { dir: path.join(home(), ".claude", "skills"), source: "claude-compat" },
    { dir: path.join(home(), ".cursor", "skills"), source: "cursor" },
    { dir: agentsSkills(), source: "agents" },
  ]);
  return { providerId: "cursor-acp", skills, readonly: true };
}

/* ----------------------------------------------------------------- devin */

const DEVIN_CONFIG = () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "devin", "config.json");

const DEVIN_IMPORT_SOURCES = [
  { key: "claude", label: "Claude Code", dir: () => path.join(home(), ".claude", "skills") },
  { key: "codex", label: "Codex", dir: () => path.join(home(), ".codex", "skills") },
  { key: "kiro", label: "Kiro", dir: () => path.join(home(), ".kiro", "skills") },
  { key: "copilot", label: "Copilot", dir: () => path.join(home(), ".copilot", "skills") },
  { key: "windsurf", label: "Windsurf", dir: () => path.join(home(), ".codeium", "windsurf", "skills") },
];

async function listDevinSkills() {
  const config = (await readJson(DEVIN_CONFIG())) || {};
  const imports = config?.read_config_from || {};

  const roots = [
    { dir: path.join(home(), ".config", "devin", "skills"), source: "devin" },
    { dir: agentsSkills(), source: "agents" },
  ];
  const sources = [];
  for (const src of DEVIN_IMPORT_SOURCES) {
    const enabled = imports[src.key] !== false;
    sources.push({ key: src.key, label: src.label, enabled, dir: src.dir() });
    if (enabled) roots.push({ dir: src.dir(), source: `${src.key}-import` });
  }

  const skills = await scanRoots(roots);
  return {
    providerId: "devin-cli",
    skills,
    sources,
    readonly: true,
    settings: { configPath: DEVIN_CONFIG() },
  };
}

async function setDevinImport(key, enabled) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  const configPath = DEVIN_CONFIG();
  const config = (await readJson(configPath)) || {};
  if (!config.read_config_from || typeof config.read_config_from !== "object") {
    config.read_config_from = {};
  }
  config.read_config_from[key] = enabled;
  await writeJson(configPath, config);
  return { key, enabled };
}

/* ----------------------------------------------------------------- dispatch */

const LISTERS = {
  "koda-acp": listKodaSkills,
  "opencode-acp": listOpencodeSkills,
  "omp-acp": listOmpSkills,
  "cursor-acp": listCursorSkills,
  "devin-cli": listDevinSkills,
};

const SKILL_SETTERS = {
  "koda-acp": setKodaSkill,
  "opencode-acp": setOpencodeSkill,
  "omp-acp": setOmpSkill,
};

export function supportsAgentSkills(providerId) {
  return Boolean(LISTERS[providerId]);
}

export async function listAgentSkills(providerId) {
  const lister = LISTERS[providerId];
  if (!lister) throw new Error(`No skills support for ${providerId}`);
  return lister();
}

/**
 * body shapes:
 *   { skill: { name, enabled } }  — per-skill toggle (agents with a mechanism)
 *   { source: { key, enabled } }  — whole import source (devin-cli)
 */
export async function updateAgentSkills(providerId, body) {
  if (body.skill && typeof body.skill === "object") {
    const setter = SKILL_SETTERS[providerId];
    if (!setter) throw new Error(`${providerId} does not support per-skill toggles`);
    const { name, enabled } = body.skill;
    if (typeof name !== "string" || !name) throw new Error("skill.name is required");
    if (typeof enabled !== "boolean") throw new Error("skill.enabled must be a boolean");
    return setter(name, enabled);
  }
  if (body.source && typeof body.source === "object" && providerId === "devin-cli") {
    return setDevinImport(body.source.key, body.source.enabled);
  }
  throw new Error("Provide skill or source");
}

/* ------------------------------------------------ dashboard-installable skills */

// The per-agent discovery API above is not a replacement for the dashboard's
// installable skills: acpBase.js injects an activated skill into the prompt,
// custom-server.js resolves the skill chosen via session options, and
// /api/agent-skills manages installs/enabled state. Keep both APIs here so
// loading this module never fails with a missing-export error.

const INSTALLED_DIR = path.join(DATA_DIR, "skills");
const MAX_SKILL_BYTES = 256 * 1024;
const bundledSkillPath = (id) => fileURLToPath(new URL(`../../skills/${id}/SKILL.md`, import.meta.url));

export function getAgentSkillDirectory() {
  return INSTALLED_DIR;
}

export async function getAgentSkillsState() {
  const settings = await getSettings();
  const states = settings.agentSkills && typeof settings.agentSkills === "object" ? settings.agentSkills : {};
  const result = [];
  for (const skill of SKILLS) {
    let installed = false;
    if (skill.bundled) {
      try {
        const stat = await fs.stat(bundledSkillPath(skill.id));
        installed = stat.isFile();
      } catch {
        installed = false;
      }
    } else {
      try {
        const stat = await fs.stat(path.join(INSTALLED_DIR, skill.id, "SKILL.md"));
        installed = stat.isFile();
      } catch {
        installed = false;
      }
    }
    result.push({ ...skill, installed, enabled: installed && states[skill.id]?.enabled !== false });
  }
  return result;
}

export async function installAgentSkill(id) {
  const skill = SKILLS.find((entry) => entry.id === id);
  if (!skill) throw Object.assign(new Error("Неизвестный скилл"), { status: 404 });
  if (skill.bundled) {
    await updateSkillState(id, { enabled: true });
    return;
  }
  const source = getSkillSourceUrl(id);
  if (!source) throw Object.assign(new Error("Для этого скилла не указан источник"), { status: 400 });

  const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Object.assign(new Error(`Не удалось загрузить скилл (HTTP ${response.status})`), { status: 502 });
  const content = await response.text();
  if (!content.trim() || Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES || !/^---\s*\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(content)) {
    throw Object.assign(new Error("Файл скилла пустой, слишком большой или имеет неверный формат"), { status: 422 });
  }

  const skillDir = path.join(INSTALLED_DIR, id);
  await fs.mkdir(skillDir, { recursive: true });
  const target = path.join(skillDir, "SKILL.md");
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
  await updateSkillState(id, { enabled: true });
}

export async function updateSkillState(id, { enabled }) {
  if (!SKILLS.some((skill) => skill.id === id)) throw Object.assign(new Error("Неизвестный скилл"), { status: 404 });
  const state = (await getAgentSkillsState()).find((skill) => skill.id === id);
  if (!state?.installed) throw Object.assign(new Error("Сначала установите скилл"), { status: 409 });
  const settings = await getSettings();
  const agentSkills = settings.agentSkills && typeof settings.agentSkills === "object" ? settings.agentSkills : {};
  await updateSettings({ agentSkills: { ...agentSkills, [id]: { enabled: enabled === true } } });
}

export async function resolveEnabledAgentSkill(messages, { readFile = fs.readFile } = {}) {
  const latestUserMessage = (Array.isArray(messages) ? messages : []).filter((message) => message?.role === "user").at(-1);
  const userText = typeof latestUserMessage?.content === "string"
    ? latestUserMessage.content
    : Array.isArray(latestUserMessage?.content)
      ? latestUserMessage.content.map((part) => (part?.type === "text" || part?.type === "input_text" ? part.text || "" : "")).join("\n")
      : "";
  if (!userText) return null;

  const enabledSkills = (await getAgentSkillsState()).filter((skill) => skill.installed && skill.enabled);
  for (const skill of enabledSkills) {
    if (!matchesSkillActivation(userText, skill)) continue;
    try {
      const content = await readFile(skill.bundled ? bundledSkillPath(skill.id) : path.join(INSTALLED_DIR, skill.id, "SKILL.md"), "utf8");
      return { id: skill.id, name: skill.name, content };
    } catch {
      return null;
    }
  }
  return null;
}

/** Resolve one skill selected explicitly in an ACP session option. */
export async function resolveEnabledAgentSkillById(id, { readFile = fs.readFile } = {}) {
  if (typeof id !== "string" || !id || id === "none") return null;
  const skill = SKILLS.find((entry) => entry.id === id);
  if (!skill) return null;
  const state = (await getAgentSkillsState()).find((entry) => entry.id === id);
  if (!state?.installed || !state.enabled) return null;
  try {
    const file = skill.bundled ? bundledSkillPath(id) : path.join(INSTALLED_DIR, id, "SKILL.md");
    const content = await readFile(file, "utf8");
    return { id: skill.id, name: skill.name, content };
  } catch {
    return null;
  }
}
