import { NextResponse } from "next/server";
import { addMemory } from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

const SCOPES = new Set(["project", "thread"]);

// POST /api/project-memory/add
// Body: { project, scope?, kind?, title?, content, source?, sourceRef?, status? }
// content is secret-redacted inside the repo before storage.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { project, scope = "project", kind = "note", title = "", content,
          source = null, sourceRef = null, status = "active" } = body || {};
  if (!project || typeof content !== "string" || !content.trim()) {
    return NextResponse.json({ error: "project and non-empty content are required" }, { status: 400 });
  }
  if (!SCOPES.has(scope)) {
    return NextResponse.json({ error: `scope must be one of: ${[...SCOPES].join(", ")}` }, { status: 400 });
  }
  try {
    const result = await addMemory({
      projectRoot: project, scope, kind, title, content,
      source, sourceRef, status,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
