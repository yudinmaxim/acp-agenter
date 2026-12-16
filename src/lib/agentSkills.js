import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings, updateSettings } from "@/lib/localDb";
import {
  SKILLS,
  SKILL_BUNDLES,
  getSkillBundle,
  getSkillSourceUrl,
  matchesSkillActivation,
  DEFAULT_SKILL_IDS,
} from "@/shared/constants/skills";
import { BUNDLE_ARCHIVE_LIMITS, extractBundleSkills, isSafeSkillFilePath } from "@/lib/skillBundleArchive";

const INSTALLED_DIR = path.join(DATA_DIR, "skills");
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_BUNDLE_ARCHIVE_BYTES = BUNDLE_ARCHIVE_LIMITS.maxArchiveBytes;
const BUNDLE_FETCH_TIMEOUT_MS = 30000;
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

/**
 * Bundle cards for the dashboard: version, requirements and how much of the
 * package is already installed. The bundle is a group action over SKILLS
 * members, so it never adds a second copy of the same 23 rows.
 */
export async function getSkillBundlesState() {
  const skills = await getAgentSkillsState();
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  return SKILL_BUNDLES.map((bundle) => {
    const installedIds = bundle.skillIds.filter((id) => byId.get(id)?.installed);
    return {
      id: bundle.id,
      name: bundle.name,
      description: bundle.description,
      repoUrl: bundle.repoUrl,
      ref: bundle.ref,
      commit: bundle.commit,
      compatibility: bundle.compatibility,
      requirements: bundle.requirements,
      total: bundle.skillIds.length,
      installedCount: installedIds.length,
      installedIds,
      installed: installedIds.length === bundle.skillIds.length,
    };
  });
}

async function downloadBundleArchive(bundle) {
  let response;
  try {
    response = await fetch(bundle.archiveUrl, { signal: AbortSignal.timeout(BUNDLE_FETCH_TIMEOUT_MS) });
  } catch {
    throw Object.assign(new Error(`Не удалось скачать пакет ${bundle.name}`), { status: 502 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Не удалось скачать пакет ${bundle.name} (HTTP ${response.status})`), { status: 502 });
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.byteLength > MAX_BUNDLE_ARCHIVE_BYTES) {
    throw Object.assign(new Error(`Архив пакета ${bundle.name} пустой или слишком большой`), { status: 422 });
  }
  return buffer;
}

/**
 * Replace a skill directory with the files from the bundle archive. The temp
 * directory keeps a failed unpack from destroying the previous install.
 */
async function writeBundleSkill(bundle, skillId, files) {
  if (!Array.isArray(files) || !files.length) {
    throw Object.assign(new Error(`В пакете нет файлов скилла ${skillId}`), { status: 422 });
  }
  if (!files.some((file) => file.path === "SKILL.md")) {
    throw Object.assign(new Error(`В пакете нет SKILL.md для ${skillId}`), { status: 422 });
  }

  const dir = path.join(INSTALLED_DIR, skillId);
  const temp = path.join(INSTALLED_DIR, `.install-${skillId}-${process.pid}-${Date.now()}`);
  await fs.rm(temp, { recursive: true, force: true });
  try {
    for (const file of files) {
      if (!isSafeSkillFilePath(file.path)) {
        throw Object.assign(new Error(`Небезопасный путь в пакете: ${file.path}`), { status: 422 });
      }
      const target = path.join(temp, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data, { mode: 0o600 });
    }
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(INSTALLED_DIR, { recursive: true });
    await fs.rename(temp, dir);
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Enable several freshly written skills with one settings write. */
async function enableSkillStates(ids) {
  if (!ids.length) return;
  const settings = await getSettings();
  const agentSkills = settings.agentSkills && typeof settings.agentSkills === "object" ? settings.agentSkills : {};
  const next = { ...agentSkills };
  for (const id of ids) next[id] = { enabled: true };
  await updateSettings({ agentSkills: next });
}

async function installBundleSkills(bundle, skillIds) {
  const archive = await downloadBundleArchive(bundle);
  const extracted = extractBundleSkills(archive, bundle);
  const installed = [];
  const failed = [];
  for (const skillId of skillIds) {
    try {
      await writeBundleSkill(bundle, skillId, extracted.get(skillId));
      installed.push(skillId);
    } catch (error) {
      failed.push({ id: skillId, error: error.message || "Не удалось установить скилл" });
    }
  }
  await enableSkillStates(installed);
  return { bundleId: bundle.id, installed, failed };
}

/**
 * Install every skill of a pinned bundle. Partial failures are reported per
 * skill instead of aborting the whole package: the successfully unpacked ones
 * stay installed and enabled.
 */
export async function installSkillBundle(bundleId) {
  const bundle = getSkillBundle(bundleId);
  if (!bundle) throw Object.assign(new Error("Неизвестный пакет скиллов"), { status: 404 });
  return installBundleSkills(bundle, bundle.skillIds);
}

export async function installAgentSkill(id) {
  const skill = SKILLS.find((entry) => entry.id === id);
  if (!skill) throw Object.assign(new Error("Неизвестный скилл"), { status: 404 });
  if (skill.bundled) {
    await updateSkillState(id, { enabled: true });
    return;
  }
  if (skill.bundle) {
    const bundle = getSkillBundle(skill.bundle);
    if (!bundle) throw Object.assign(new Error("Пакет этого скилла не настроен"), { status: 400 });
    const result = await installBundleSkills(bundle, [id]);
    const failure = result.failed.find((entry) => entry.id === id);
    if (failure) throw Object.assign(new Error(failure.error), { status: 422 });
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

/** Resolve the always-on baseline skills that accompany every prompt. */
export async function resolveDefaultAgentSkills({ readFile = fs.readFile } = {}) {
  const skills = [];
  for (const id of DEFAULT_SKILL_IDS) {
    const skill = await resolveEnabledAgentSkillById(id, { readFile });
    if (skill && !skills.some((entry) => entry.id === skill.id)) skills.push(skill);
  }
  return skills;
}
