import { NextResponse } from "next/server";
import { searchMemory } from "@/lib/db/repos/projectMemoryRepo.js";
import { ALL_MEMORY_KINDS, MEMORY_SCOPES, isMemoryKind, isMemoryScope } from "@/shared/constants/memory.js";

export const dynamic = "force-dynamic";

// GET /api/project-memory/search?q=...&project=<root>&scope=&kinds=&limit=
// Pilot project memory (SPEC §13 phase B). Local dashboard API — same trust
// level as the other /api routes (no per-route auth in this codebase).
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const project = searchParams.get("project");
  const q = searchParams.get("q") || "";
  if (!project) {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  const scope = searchParams.get("scope") || null;
  const kinds = searchParams.get("kinds") ? searchParams.get("kinds").split(",").filter(Boolean) : null;
  if (scope && !isMemoryScope(scope)) {
    return NextResponse.json({ error: `scope must be one of: ${MEMORY_SCOPES.join(", ")}` }, { status: 400 });
  }
  const badKinds = (kinds || []).filter((kind) => !isMemoryKind(kind));
  if (badKinds.length) {
    return NextResponse.json(
      { error: `unknown kind(s): ${badKinds.join(", ")}; allowed: ${ALL_MEMORY_KINDS.join(", ")}` },
      { status: 400 },
    );
  }
  try {
    const results = await searchMemory({
      projectRoot: project,
      q,
      scope,
      kinds,
      status: searchParams.get("status") || null,
      limit: Number(searchParams.get("limit")) || 10,
    });
    return NextResponse.json({ results });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
