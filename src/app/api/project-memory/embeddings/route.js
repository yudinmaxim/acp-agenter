import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getAdapter } from "@/lib/db/driver.js";
import { reindexMemoryEmbeddings } from "@/lib/db/repos/projectMemoryRepo.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [settings, db] = await Promise.all([getSettings(), getAdapter()]);
    const model = settings.memory?.embeddingModel || "";
    const row = db.get(
      `SELECT COUNT(*) AS count FROM projectMemoryEmbeddings e
       JOIN projectMemory m ON m.id=e.memoryId WHERE e.model=?`, [model],
    );
    const total = db.get("SELECT COUNT(*) AS count FROM projectMemory");
    const next = model ? db.get(
      `SELECT MIN(m.id) AS id FROM projectMemory m LEFT JOIN projectMemoryEmbeddings e
       ON e.memoryId=m.id AND e.model=? WHERE e.memoryId IS NULL`, [model],
    ) : null;
    return NextResponse.json({
      model,
      indexed: row?.count || 0,
      total: total?.count || 0,
      nextAfterId: next?.id ? Math.max(0, next.id - 1) : 0,
      done: !next?.id,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}

export async function PATCH(request) {
  let body;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const model = typeof body?.model === "string" ? body.model.trim() : null;
  if (model === null) return NextResponse.json({ error: "model must be a string" }, { status: 400 });
  try {
    if (model) {
      const [{ getModelInfo }, { getEmbeddingAdapter }] = await Promise.all([
        import("@/sse/services/model.js"),
        import("open-sse/handlers/embeddingProviders/index.js"),
      ]);
      const modelInfo = await getModelInfo(model);
      if (!modelInfo?.provider) {
        return NextResponse.json({ error: `Unknown model: ${model}` }, { status: 400 });
      }
      if (!getEmbeddingAdapter(modelInfo.provider)) {
        return NextResponse.json({ error: `Provider '${modelInfo.provider}' does not support embeddings` }, { status: 400 });
      }
    }
    const settings = await updateSettings({ memory: { ...(await getSettings()).memory, embeddingModel: model } });
    return NextResponse.json({ model: settings.memory.embeddingModel });
  } catch (error) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const settings = await getSettings();
    if (!settings.memory?.embeddingModel) {
      return NextResponse.json({ error: "Select an embedding model first" }, { status: 400 });
    }
    let body = {};
    try { body = await request.json(); } catch { /* first batch may omit a body */ }
    const result = await reindexMemoryEmbeddings({
      afterId: body && typeof body === "object" ? body.afterId : 0,
      projectRoot: body && typeof body.projectRoot === "string" ? body.projectRoot : null,
    });
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 });
  }
}
