import { NextResponse } from "next/server";
import { getAgentSkillsState, installAgentSkill, updateSkillState } from "@/lib/agentSkills";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({ skills: await getAgentSkillsState() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Не удалось загрузить список скиллов" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || "");
    if (body.action === "install") {
      await installAgentSkill(id);
      return NextResponse.json({ ok: true, id });
    }
    if (body.action === "toggle" && typeof body.enabled === "boolean") {
      await updateSkillState(id, { enabled: body.enabled });
      return NextResponse.json({ ok: true, id, enabled: body.enabled });
    }
    return NextResponse.json({ error: "Неизвестное действие" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Не удалось изменить скилл" }, { status: error.status || 500 });
  }
}
