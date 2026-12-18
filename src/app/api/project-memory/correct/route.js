import { NextResponse } from "next/server";
import { correctMemory } from "@/lib/db/repos/projectMemoryRepo.js";
import { ALL_MEMORY_KINDS, isMemoryKind } from "@/shared/constants/memory.js";

export const dynamic = "force-dynamic";

// POST /api/project-memory/correct
// Body: { id, title?, content?, kind?, status?, meta?, mode?: "replace"|"append" }
// Corrects the card in place (new revision) instead of storing a duplicate.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { id, title, content, kind, status, meta, mode = "replace" } = body || {};
  if (!id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }
  if (kind !== undefined && !isMemoryKind(kind)) {
    return NextResponse.json(
      { error: `kind must be one of: ${ALL_MEMORY_KINDS.join(", ")}` },
      { status: 400 },
    );
  }
  if (mode !== "replace" && mode !== "append") {
    return NextResponse.json({ error: "mode must be 'replace' or 'append'" }, { status: 400 });
  }
  try {
    const result = await correctMemory({ id, title, content, kind, status, meta, mode });
    return NextResponse.json({ result });
  } catch (err) {
    const message = String(err?.message || err);
    const code = message.includes("not found")
      ? 404
      : message.includes("needs at least one") || message.includes("numeric id")
        ? 400
        : 500;
    return NextResponse.json({ error: message }, { status: code });
  }
}
