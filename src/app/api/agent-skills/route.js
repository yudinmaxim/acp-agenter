import { NextResponse } from "next/server";
import {
  getAgentSkillsState,
  getSkillBundlesState,
  installAgentSkill,
  installSkillBundle,
  updateSkillState,
} from "@/lib/agentSkills";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [skills, bundles] = await Promise.all([getAgentSkillsState(), getSkillBundlesState()]);
    return NextResponse.json({ skills, bundles }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Не удалось загрузить список скиллов" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || "");
    const bundle = String(body.bundle || "");
    if (body.action === "install") {
      await installAgentSkill(id);
      return NextResponse.json({ ok: true, id });
    }
    if (body.action === "install-bundle" && bundle) {
      const result = await installSkillBundle(bundle);
      return NextResponse.json({ ok: result.failed.length === 0, ...result });
    }
    if (body.action === "toggle" && typeof body.enabled === "boolean") {
      await updateSkillState(id, { enabled: body.enabled });
      return NextResponse.json({ ok: true, id, enabled: body.enabled });
    }
    return NextResponse.json({ error: "Неизвестное действие" }, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      { error: error.message || "Не удалось выполнить действие" },
      { status: error.status || 500 },
    );
  }
}
