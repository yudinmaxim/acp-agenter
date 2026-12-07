import { NextResponse } from "next/server";
import { listMemory, removeMemory, updateMemoryStatus, getMemory } from "@/lib/db/repos/projectMemoryRepo.js";
import { ALL_MEMORY_KINDS, MEMORY_SCOPES, isMemoryKind, isMemoryScope } from "@/shared/constants/memory.js";

export const dynamic = "force-dynamic";

// GET /api/project-memory/list?project=<root>&scope=&kind=&status=&limit=
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const project = searchParams.get("project");
  if (!project) {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  const scope = searchParams.get("scope") || null;
  const kind = searchParams.get("kind") || null;
  if (scope && !isMemoryScope(scope)) {
    return NextResponse.json({ error: `scope must be one of: ${MEMORY_SCOPES.join(", ")}` }, { status: 400 });
  }
  if (kind && !isMemoryKind(kind)) {
    return NextResponse.json({ error: `kind must be one of: ${ALL_MEMORY_KINDS.join(", ")}` }, { status: 400 });
  }
  try {
    const results = await listMemory({
      projectRoot: project,
      scope,
      kind,
      status: searchParams.get("status") ?? "active",
      limit: Number(searchParams.get("limit")) || 100,
    });
    return NextResponse.json({ results });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

// PATCH /api/project-memory/list  { id, status }  — confirm/reject/archive
export async function PATCH(request) {
  let body;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { id, status } = body || {};
  if (!id || !status) {
    return NextResponse.json({ error: "id and status are required" }, { status: 400 });
  }
  try {
    const row = await updateMemoryStatus(id, status);
    if (!row) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ result: row });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

// DELETE /api/project-memory/list?id=<id>
export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const id = Number(searchParams.get("id"));
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  try {
    const existing = await getMemory(id);
    if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });
    await removeMemory(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
