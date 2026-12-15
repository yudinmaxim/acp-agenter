import { NextResponse } from "next/server";
import { cleanupJunkTurns } from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

// POST /api/project-memory/cleanup  { project, dryRun? }
// Removes auto-harvested turns whose user prompt is only filler/continuation
// ("давай", "продолжай", "кидай коммит"). Project facts/decisions and
// meaningful turns are untouched.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { project, dryRun = false } = body || {};
  if (!project || typeof project !== "string") {
    return NextResponse.json({ error: "project (projectRoot) is required" }, { status: 400 });
  }
  try {
    const result = await cleanupJunkTurns({ projectRoot: project, dryRun: Boolean(dryRun) });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
