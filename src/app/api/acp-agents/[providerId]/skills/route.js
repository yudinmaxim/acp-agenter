import { NextResponse } from "next/server";
import { PROVIDERS } from "open-sse/config/providers.js";
import {
  listCodexSkills,
  setCodexSkillEnabled,
  setCodexPluginEnabled,
  setCodexSkillsSetting,
} from "@/lib/codexSkills";
import path from "node:path";

export const dynamic = "force-dynamic";

function isCodexAcp(providerId) {
  return providerId === "codex-acp" && Boolean(PROVIDERS[providerId]);
}

/**
 * GET /api/acp-agents/codex-acp/skills — every SKILL.md Codex would load,
 * with its effective enabled state and the plugins/settings behind it.
 *
 * Skills are files, not ACP state: Codex scans $CODEX_HOME/skills,
 * $CODEX_HOME/skills/.system and $CODEX_HOME/plugins/cache recursively. This
 * route reads the same locations and reports what config.toml currently
 * enables or disables.
 */
export async function GET(request, { params }) {
  const { providerId } = await params;
  try {
    if (!isCodexAcp(providerId)) {
      return NextResponse.json({ error: "Skills management is only available for codex-acp" }, { status: 400 });
    }
    return NextResponse.json(await listCodexSkills());
  } catch (error) {
    console.log("Error listing codex skills:", error);
    return NextResponse.json({ error: "Failed to list codex skills" }, { status: 500 });
  }
}

/**
 * PUT /api/acp-agents/codex-acp/skills
 *   { skill: { path, enabled } }   — per-skill override via [[skills.config]]
 *   { plugin: { id, enabled } }    — whole plugin via [plugins."id"]
 *   { setting: { key, value } }    — include_instructions | max_context_tokens | bundled_enabled
 */
export async function PUT(request, { params }) {
  const { providerId } = await params;
  try {
    if (!isCodexAcp(providerId)) {
      return NextResponse.json({ error: "Skills management is only available for codex-acp" }, { status: 400 });
    }

    const body = await request.json().catch(() => ({}));

    if (body.skill && typeof body.skill === "object") {
      const { path: file, enabled } = body.skill;
      if (typeof file !== "string" || !file) {
        return NextResponse.json({ error: "skill.path is required" }, { status: 400 });
      }
      // Only touch files that live under the codex home we scanned — the
      // config entry is an absolute path Codex will trust blindly.
      const { codexHome } = await listCodexSkills();
      const resolved = path.resolve(file);
      const homeResolved = path.resolve(codexHome);
      if (!resolved.startsWith(homeResolved + path.sep)) {
        return NextResponse.json({ error: "skill.path must be inside the codex home directory" }, { status: 400 });
      }
      const result = await setCodexSkillEnabled(resolved, enabled);
      return NextResponse.json({ success: true, ...result });
    }

    if (body.plugin && typeof body.plugin === "object") {
      const result = await setCodexPluginEnabled(body.plugin.id, body.plugin.enabled);
      return NextResponse.json({ success: true, ...result });
    }

    if (body.setting && typeof body.setting === "object") {
      const result = await setCodexSkillsSetting(body.setting.key, body.setting.value);
      return NextResponse.json({ success: true, ...result });
    }

    return NextResponse.json({ error: "Provide skill, plugin or setting" }, { status: 400 });
  } catch (error) {
    console.log("Error updating codex skills:", error);
    return NextResponse.json({ error: error.message || "Failed to update codex skills" }, { status: 500 });
  }
}
