import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings, updateSettings } from "@/lib/localDb";
import { SKILLS, getSkillSourceUrl, matchesSkillActivation } from "@/shared/constants/skills";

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
