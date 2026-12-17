import { NextResponse } from "next/server";
import {
  getAcpDialogueById,
  normalizeDialogueMessages,
} from "@/lib/db/repos/acpDialoguesRepo.js";
import { getDialogueProviderInfo } from "@/lib/acpDialogueInfo.js";

export const dynamic = "force-dynamic";

// GET /api/acp-dialogues/<id> — conversation for the web viewer.
export async function GET(_request, { params }) {
  try {
    const { id } = await params;
    const dialogue = await getAcpDialogueById(id);
    if (!dialogue) {
      return NextResponse.json({ error: "dialogue not found" }, { status: 404 });
    }
    const messages = normalizeDialogueMessages(dialogue);
    return NextResponse.json({
      dialogue: {
        id: dialogue.id,
        cwd: dialogue.cwd,
        provider: dialogue.provider,
        currentModel: dialogue.currentModel,
        createdAt: dialogue.createdAt,
        updatedAt: dialogue.updatedAt,
        skillId: dialogue.skillId || "none",
        skillIds: Array.isArray(dialogue.skillIds) ? dialogue.skillIds : [],
        baselineSkills: dialogue.baselineSkills !== false,
        executionMode: dialogue.executionMode || "development",
        historyDropped: dialogue.historyDropped || 0,
        messageCount: messages.length,
        messages,
      },
      provider: getDialogueProviderInfo(dialogue.provider),
    });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
