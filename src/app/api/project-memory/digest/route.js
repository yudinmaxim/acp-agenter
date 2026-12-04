import { NextResponse } from "next/server";
import { digestMemory } from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

// GET /api/project-memory/digest?project=<root>
// Compiled "current truth" text — the same payload injected into ACP prompts.
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const project = searchParams.get("project");
  if (!project) {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  try {
    const digest = await digestMemory({ projectRoot: project });
    return NextResponse.json({ digest });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
