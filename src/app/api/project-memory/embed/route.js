import { NextResponse } from "next/server";
import {
  indexMemoryEmbeddings,
  memoryEmbeddingStatus,
} from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

// /api/project-memory/embed
//   GET  ?project=<root>  → { model, total, embedded, current }
//   POST { project?, force? } → backfill vectors; 400 when no model is set

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const project = searchParams.get("project") || null;
  try {
    return NextResponse.json(await memoryEmbeddingStatus({ projectRoot: project }));
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* an empty body means "all projects, only missing vectors" */
  }
  const project = typeof body?.project === "string" && body.project.trim() ? body.project.trim() : null;
  try {
    return NextResponse.json(
      await indexMemoryEmbeddings({ projectRoot: project, force: body?.force === true }),
    );
  } catch (err) {
    const message = String(err?.message || err);
    const status = message.includes("not configured") ? 400 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
