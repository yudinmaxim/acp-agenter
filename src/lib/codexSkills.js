/**
 * codexSkills — read and manage the skills Codex CLI loads into its context.
 *
 * Codex does not expose skills over ACP; they are files on disk:
 *   - user skills:        $CODEX_HOME/skills (recursive SKILL.md files)
 *   - system (bundled):   $CODEX_HOME/skills/.system
 *   - plugin skills:      $CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<ver>/skills
 *
 * Enable/disable is written back to $CODEX_HOME/config.toml using Codex's own
 * knobs (see openai/codex docs):
 *   [[skills.config]] path|name + enabled   — per-skill override, last match wins
 *   [skills.bundled] enabled                — all system skills at once
 *   [plugins."<name>@<marketplace>"] enabled — every skill a plugin ships
 */

import fs from "fs/promises";
import path from "path";
import os from "os";
import { parseTOML, stringifyTOML } from "confbox";

const CODEX_HOME = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const configPath = () => path.join(CODEX_HOME(), "config.toml");

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readConfig() {
  try {
    return parseTOML(await fs.readFile(configPath(), "utf-8")) || {};
  } catch {
    return {};
  }
}

async function writeConfig(parsed) {
  await fs.writeFile(configPath(), stringifyTOML(parsed));
}

/** Walk a directory for SKILL.md files, bounded depth so caches can't run away. */
async function findSkillFiles(dir, depth = 0, out = []) {
  if (depth > 6 || out.length > 2000) return out;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await findSkillFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(full);
    }
  }
  return out;
}

/** Minimal YAML frontmatter reader — skills only need name/description scalars. */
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
    const text = await fs.readFile(file, "utf-8");
    return parseFrontmatter(text);
  } catch {
    return {};
  }
}

/**
 * Last matching `[[skills.config]]` entry wins; match on absolute path first,
 * then on exact name (Codex accepts either selector).
 */
function skillOverride(config, { name, file }) {
  const rules = config?.skills?.config;
  if (!Array.isArray(rules)) return null;
  let result = null;
  for (const rule of rules) {
    if (!rule || typeof rule.enabled !== "boolean") continue;
    if (rule.path === file || rule.name === name) result = rule.enabled;
  }
  return result;
}

function pluginKey(marketplace, plugin) {
  return `${plugin}@${marketplace}`;
}

/**
 * List every skill Codex would offer, with the state the router can change.
 * `enabled` already folds in plugin-level and bundled-level disables so the UI
 * shows what Codex will actually load, not just the per-skill override.
 */
export async function listCodexSkills() {
  const home = CODEX_HOME();
  const config = await readConfig();
  const skills = [];

  const bundledEnabled = config?.skills?.bundled?.enabled !== false;

  // User + system skills under $CODEX_HOME/skills (system lives in .system/)
  const userSkillsDir = path.join(home, "skills");
  for (const file of await findSkillFiles(userSkillsDir)) {
    const meta = await readSkill(file);
    const dirName = path.basename(path.dirname(file));
    const name = meta.name || dirName;
    const source = file.includes(`${path.sep}.system${path.sep}`) ? "system" : "user";
    const override = skillOverride(config, { name, file });
    const enabled = source === "system" ? bundledEnabled && (override ?? true) : (override ?? true);
    skills.push({
      name,
      description: meta.description || "",
      path: file,
      source,
      enabled,
    });
  }

  // Plugin skills under $CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills
  const pluginsDir = path.join(home, "plugins", "cache");
  const plugins = [];
  let marketplaces = [];
  try {
    marketplaces = await fs.readdir(pluginsDir, { withFileTypes: true });
  } catch {
    marketplaces = [];
  }
  for (const market of marketplaces) {
    if (!market.isDirectory()) continue;
    const marketDir = path.join(pluginsDir, market.name);
    let pluginDirs = [];
    try {
      pluginDirs = await fs.readdir(marketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const pluginDir of pluginDirs) {
      if (!pluginDir.isDirectory()) continue;
      const versionsDir = path.join(marketDir, pluginDir.name);
      let versions = [];
      try {
        versions = await fs.readdir(versionsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      // Only the newest installed version ships skills worth listing.
      const version = versions.filter((v) => v.isDirectory()).map((v) => v.name).sort().pop();
      if (!version) continue;
      const skillsRoot = path.join(versionsDir, version, "skills");
      const files = await findSkillFiles(skillsRoot);
      if (!files.length) continue;

      const key = pluginKey(market.name, pluginDir.name);
      const pluginEnabled = config?.plugins?.[key]?.enabled !== false;
      plugins.push({ id: key, name: pluginDir.name, marketplace: market.name, enabled: pluginEnabled, skillCount: files.length });

      for (const file of files) {
        const meta = await readSkill(file);
        const name = meta.name || path.basename(path.dirname(file));
        const override = skillOverride(config, { name, file });
        skills.push({
          name,
          description: meta.description || "",
          path: file,
          source: "plugin",
          plugin: key,
          enabled: pluginEnabled && (override ?? true),
        });
      }
    }
  }

  return {
    codexHome: home,
    skills,
    plugins,
    settings: {
      includeInstructions: config?.skills?.include_instructions !== false,
      maxContextTokens: config?.skills?.max_context_tokens ?? null,
      bundledEnabled,
      modelReasoningEffort: config?.model_reasoning_effort ?? null,
    },
  };
}

/**
 * Flip one skill. Writes a `[[skills.config]]` entry keyed by absolute path —
 * the most precise selector Codex accepts. Re-enabling replaces any earlier
 * rule for the same path; rules for other skills are preserved.
 */
export async function setCodexSkillEnabled(file, enabled) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  const config = await readConfig();
  if (!config.skills || typeof config.skills !== "object") config.skills = {};
  if (!Array.isArray(config.skills.config)) config.skills.config = [];

  const rules = config.skills.config;
  const idx = rules.findIndex((r) => r && r.path === file);
  if (idx >= 0) rules[idx] = { ...rules[idx], path: file, enabled };
  else rules.push({ path: file, enabled });

  await writeConfig(config);
  return { path: file, enabled };
}

/** Flip a whole plugin — covers every skill it ships in one config entry. */
export async function setCodexPluginEnabled(id, enabled) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  if (!/^[\w.-]+@[\w.-]+$/.test(id)) throw new Error("invalid plugin id");
  const config = await readConfig();
  if (!config.plugins || typeof config.plugins !== "object") config.plugins = {};
  config.plugins[id] = { ...(config.plugins[id] || {}), enabled };
  await writeConfig(config);
  return { id, enabled };
}

/** Global knobs worth surfacing next to the list. */
export async function setCodexSkillsSetting(key, value) {
  const config = await readConfig();

  // `model_reasoning_effort` is a top-level Codex key, not a skills one, so it
  // is handled before the skills table is touched.
  if (key === "model_reasoning_effort") {
    const allowed = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
    if (value === null || value === "") {
      delete config.model_reasoning_effort;
      await writeConfig(config);
      return { key, value: null };
    }
    if (typeof value !== "string" || !allowed.has(value)) {
      throw new Error("model_reasoning_effort must be one of: none, minimal, low, medium, high, xhigh");
    }
    config.model_reasoning_effort = value;
    await writeConfig(config);
    return { key, value };
  }

  if (!config.skills || typeof config.skills !== "object") config.skills = {};

  if (key === "include_instructions") {
    if (typeof value !== "boolean") throw new Error("include_instructions must be a boolean");
    config.skills.include_instructions = value;
  } else if (key === "max_context_tokens") {
    if (value !== null && (!Number.isInteger(value) || value <= 0)) {
      throw new Error("max_context_tokens must be a positive integer or null");
    }
    if (value === null) delete config.skills.max_context_tokens;
    else config.skills.max_context_tokens = value;
  } else if (key === "bundled_enabled") {
    if (typeof value !== "boolean") throw new Error("bundled_enabled must be a boolean");
    if (!config.skills.bundled || typeof config.skills.bundled !== "object") config.skills.bundled = {};
    config.skills.bundled.enabled = value;
  } else {
    throw new Error(`unknown skills setting: ${key}`);
  }
  await writeConfig(config);
  return { key, value };
}
