import { NextResponse } from "next/server";
import {
  getAcpDialogueProjects,
  getAcpDialogueSummaries,
} from "@/lib/db/repos/acpDialoguesRepo.js";
import { getDialogueProviderInfo, getHostAcpAgents } from "@/lib/acpDialogueInfo.js";

export const dynamic = "force-dynamic";

// GET /api/acp-dialogues?cwd=&q=&limit=&offset=
// Summary cards for the web viewer: no transcript/data blobs in the response.
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const cwd = searchParams.get("cwd") || null;
  const q = searchParams.get("q") || "";
  const limit = Number(searchParams.get("limit")) || 100;
  const offset = Number(searchParams.get("offset")) || 0;
  try {
    const [{ dialogues, total }, projects] = await Promise.all([
      getAcpDialogueSummaries({ cwd, q, limit, offset }),
      getAcpDialogueProjects(),
    ]);
    const providerIds = [...new Set(dialogues.map((d) => d.provider).filter(Boolean))];
    const providers = Object.fromEntries(
      providerIds.map((id) => [id, getDialogueProviderInfo(id)]),
    );
    return NextResponse.json({
      dialogues,
      total,
      projects,
      providers,
      agents: getHostAcpAgents(),
    });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
