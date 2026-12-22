import { NextResponse } from "next/server";
import { getTeamByDialogueId, upsertTeam, deleteTeam } from "@/lib/db/repos/teamRepo.js";
import { getAcpDialogueById } from "@/lib/db/repos/acpDialoguesRepo.js";
import { ensureTeamForDialogue, resyncTeamFromFile, loadTeamFileConfig } from "@/lib/team/projectFile.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function dialogueCwd(id) {
  const stored = await getAcpDialogueById(id).catch(() => null);
  return stored?.cwd || null;
}

// GET /api/acp-dialogues/<id>/team — the team bound to this dialogue.
// Seeds from .acp-agenter/team.json when no roster exists yet; the
// response reports where the roster came from and whether a project
// file is available for resync.
export async function GET(_request, { params }) {
  const { id } = await params;
  try {
    const cwd = await dialogueCwd(id);
    const { team, source, path: filePath, error } = await ensureTeamForDialogue({ dialogueId: id, cwd });
    const fileConfig = cwd ? loadTeamFileConfig(cwd) : null;
    return NextResponse.json({
      team,
      source,
      file: fileConfig && !fileConfig.error
        ? { path: fileConfig.path, name: fileConfig.config.name || null, lead: fileConfig.config.lead || null, members: fileConfig.config.roster.length }
        : fileConfig?.error ? { path: fileConfig.path, error: fileConfig.error } : null,
      ...(error ? { error } : {}),
    });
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

// POST /api/acp-dialogues/<id>/team — resync the roster from the project's
// .acp-agenter/team.json (explicit overwrite of DB edits).
export async function POST(_request, { params }) {
  const { id } = await params;
  try {
    const cwd = await dialogueCwd(id);
    const { team, error, path: filePath } = await resyncTeamFromFile({ dialogueId: id, cwd });
    if (!team) {
      return NextResponse.json({ error: error || "resync failed" }, { status: filePath ? 400 : 404 });
    }
    return NextResponse.json({ team, source: "file", path: filePath });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

// DELETE /api/acp-dialogues/<id>/team — remove the team and its stores.
// The next prompt re-seeds from the project file if one exists.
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
