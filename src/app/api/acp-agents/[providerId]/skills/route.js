import { NextResponse } from "next/server";
import { PROVIDERS } from "open-sse/config/providers.js";
import { getExecutor } from "open-sse/executors/index.js";
import {
  listCodexSkills,
  setCodexSkillEnabled,
  setCodexPluginEnabled,
  setCodexSkillsSetting,
} from "@/lib/codexSkills";
import { listAgentSkills, updateAgentSkills, supportsAgentSkills } from "@/lib/acpAgentSkills";
import path from "node:path";

export const dynamic = "force-dynamic";

function isAcpProvider(providerId) {
  return Boolean(PROVIDERS[providerId]) && Boolean(getExecutor(providerId)?.acp);
}

function supportsSkills(providerId) {
  return providerId === "codex-acp" || supportsAgentSkills(providerId);
}

/**
 * GET /api/acp-agents/<id>/skills — every skill the agent CLI would load, with
 * its effective enabled state.
 *
 * Skills are files, not ACP state: each agent scans its own config dir for
 * SKILL.md files. This route reads the same locations and reports what the
 * agent's config currently enables or disables.
 */
export async function GET(request, { params }) {
  const { providerId } = await params;
  try {
    if (!isAcpProvider(providerId) || !supportsSkills(providerId)) {
      return NextResponse.json({ error: `No skills support for ${providerId}` }, { status: 400 });
    }
    if (providerId === "codex-acp") return NextResponse.json(await listCodexSkills());
    return NextResponse.json(await listAgentSkills(providerId));
  } catch (error) {
    console.log("Error listing agent skills:", error);
    return NextResponse.json({ error: "Failed to list agent skills" }, { status: 500 });
  }
}

/**
 * PUT /api/acp-agents/<id>/skills
 *
 * codex-acp:
 *   { skill: { path, enabled } }   — per-skill override via [[skills.config]]
 *   { plugin: { id, enabled } }    — whole plugin via [plugins."id"]
 *   { setting: { key, value } }    — include_instructions | max_context_tokens | bundled_enabled
 *
 * other agents:
 *   { skill: { name, enabled } }   — per-skill toggle in the agent's own config
 *   { source: { key, enabled } }   — whole import source (devin-cli only)
 */
export async function PUT(request, { params }) {
  const { providerId } = await params;
  try {
    if (!isAcpProvider(providerId) || !supportsSkills(providerId)) {
      return NextResponse.json({ error: `No skills support for ${providerId}` }, { status: 400 });
    }

    const body = await request.json().catch(() => ({}));

    if (providerId === "codex-acp") {
      if (body.skill && typeof body.skill === "object") {
        const { path: file, enabled } = body.skill;
        if (typeof file !== "string" || !file) {
          return NextResponse.json({ error: "skill.path is required" }, { status: 400 });
        }
        // Only touch files inside the codex home we scanned — the config entry
        // is an absolute path Codex will trust blindly.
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
    }

    const result = await updateAgentSkills(providerId, body);
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.log("Error updating agent skills:", error);
    return NextResponse.json({ error: error.message || "Failed to update agent skills" }, { status: 500 });
  }
}
