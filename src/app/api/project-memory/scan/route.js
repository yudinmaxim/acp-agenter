import { NextResponse } from "next/server";
import { listMemory } from "@/lib/db/repos/projectMemoryRepo.js";
import { ensureStructureMemory, scanProject } from "@/lib/memory/projectScanner.js";

export const dynamic = "force-dynamic";

// GET /api/project-memory/scan?project=<root>
// Returns the stored scanner/writer structure cards for the project.
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const project = searchParams.get("project");
  if (!project) {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  try {
    const cards = await listMemory({ projectRoot: project, scope: "project", kind: "structure", limit: 50 });
    return NextResponse.json({ results: cards });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

// POST /api/project-memory/scan  { project, force?, preview? }
// preview=true returns the map without writing it (useful for a dashboard
// preview); otherwise the scanner-owned card is upserted if stale.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { project, force = false, preview = false } = body || {};
  if (!project || typeof project !== "string") {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  try {
    if (preview) {
      const map = scanProject(project);
      if (!map) return NextResponse.json({ error: "project root is not a readable directory" }, { status: 400 });
      return NextResponse.json({ ok: true, preview: true, card: map });
    }
    const result = await ensureStructureMemory({ projectRoot: project, force: Boolean(force) });
    if (!result) {
      return NextResponse.json({ error: "project root is not a readable directory" }, { status: 400 });
    }
    return NextResponse.json({ ok: true, scanned: result.scanned, changed: result.changed, card: result.card });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
