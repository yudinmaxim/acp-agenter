import { NextResponse } from "next/server";
import { getTeamByDialogueId, upsertTeam, deleteTeam } from "@/lib/db/repos/teamRepo.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/acp-dialogues/<id>/team — the team bound to this dialogue, or null.
export async function GET(_request, { params }) {
  const { id } = await params;
  try {
    const team = await getTeamByDialogueId(id);
    return NextResponse.json({ team });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

// PUT /api/acp-dialogues/<id>/team — create/replace the team roster.
// Body: { name?, lead?, roster: [{name, provider, model?, rolePrompt?, allowedPaths?}] }
export async function PUT(request, { params }) {
  const { id } = await params;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const team = await upsertTeam({
      dialogueId: id,
      name: body?.name,
      lead: body?.lead ?? null,
      roster: body?.roster,
      plan: body?.plan ?? null,
    });
    return NextResponse.json({ team });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 400 });
  }
}

// DELETE /api/acp-dialogues/<id>/team — remove the team and its stores.
export async function DELETE(_request, { params }) {
  const { id } = await params;
  try {
    const team = await getTeamByDialogueId(id);
    if (team) await deleteTeam(team.id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
