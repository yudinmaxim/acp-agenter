import { NextResponse } from "next/server";
import { addMemory } from "@/lib/db/repos/projectMemoryRepo.js";
import {
  MEMORY_SCOPES,
  PROJECT_MEMORY_KINDS,
  THREAD_MEMORY_KINDS,
  isAllowedKindForScope,
  isMemoryScope,
} from "@/shared/constants/memory.js";

export const dynamic = "force-dynamic";

const kindsFor = (scope) => (scope === "thread" ? THREAD_MEMORY_KINDS : PROJECT_MEMORY_KINDS);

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
          meta = null, source = null, sourceRef = null, status = "active" } = body || {};
  if (!project || typeof content !== "string" || !content.trim()) {
    return NextResponse.json({ error: "project and non-empty content are required" }, { status: 400 });
  }
  if (!isMemoryScope(scope)) {
    return NextResponse.json({ error: `scope must be one of: ${MEMORY_SCOPES.join(", ")}` }, { status: 400 });
  }
  if (!isAllowedKindForScope(scope, kind)) {
    return NextResponse.json(
      { error: `kind must be one of: ${kindsFor(scope).join(", ")} for scope '${scope}'` },
      { status: 400 },
    );
  }
  if (meta != null && (typeof meta !== "object" || Array.isArray(meta))) {
    return NextResponse.json({ error: "meta must be an object" }, { status: 400 });
  }
  try {
    const result = await addMemory({
      projectRoot: project, scope, kind, title, content, meta,
      source, sourceRef, status,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
