import { NextResponse } from "next/server";
import { listMemoryProjects } from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

// GET /api/project-memory/projects — distinct projectRoots that have memory.
export async function GET() {
  try {
    const projects = await listMemoryProjects();
    return NextResponse.json({ projects });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
