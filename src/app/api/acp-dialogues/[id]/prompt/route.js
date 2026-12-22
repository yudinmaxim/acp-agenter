import { NextResponse } from "next/server";
import {
  prepareDialoguePromptRun,
  prepareTeamPromptRun,
  runAcpDialoguePrompt,
} from "@/lib/acpDialoguePrompt.js";
import { runTeamDialoguePrompt } from "@/lib/team/runtime.js";
import { ensureTeamForDialogue } from "@/lib/team/projectFile.js";
import { getAcpDialogueById } from "@/lib/db/repos/acpDialoguesRepo.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_PROMPT_CHARS = 100_000;
const KEEPALIVE_MS = 15_000;

// POST /api/acp-dialogues/<id>/prompt — send a user prompt to the dialogue's
// agent and stream assistant chunks back as Server-Sent Events.
export async function POST(request, { params }) {
  const { id } = await params;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) {
    return NextResponse.json({ error: "Prompt text is required" }, { status: 400 });
  }
  if (text.length > MAX_PROMPT_CHARS) {
    return NextResponse.json(
      { error: `Prompt is too long (max ${MAX_PROMPT_CHARS} characters)` },
      { status: 413 },
    );
  }

  // Team mode gate (same tri-state as the ACP server path): teamMode===false
  // runs single-agent; undefined keeps legacy behaviour (a roster — DB or
  // project file — turns the team runtime on); true requires a roster.
  const storedDialogue = await getAcpDialogueById(id).catch(() => null);
  let team = null;
  if (storedDialogue?.teamMode !== false) {
    const ensured = await ensureTeamForDialogue({
      dialogueId: id,
      cwd: storedDialogue?.cwd || null,
    });
    team = ensured.team;
    if (ensured.source === "file-error") {
      return NextResponse.json(
        { error: `project team file rejected (${ensured.path}): ${ensured.error} — fix the file or turn team mode off` },
        { status: 400 },
      );
    }
    if (!team && storedDialogue?.teamMode === true) {
      return NextResponse.json(
        { error: "team mode is on but no roster is configured — set a team or turn team mode off" },
        { status: 400 },
      );
    }
  }

  let prepared;
  try {
    prepared = team
      ? await prepareTeamPromptRun(id, { team })
      : await prepareDialoguePromptRun(id);
  } catch (err) {
    return NextResponse.json(
      { error: String(err?.message || err) },
      { status: Number(err?.status) || 500 },
    );
  }

  const encoder = new TextEncoder();
  let closed = false;
  let controllerRef = null;
  let keepalive = null;
  let released = false;
  const stopKeepalive = () => {
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
  };
  const release = () => {
    if (released) return;
    released = true;
    prepared.release();
    stopKeepalive();
  };

  const send = (event) => {
    if (closed || !controllerRef) return;
    try {
      controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    } catch {
      // The client is gone, but the turn keeps running and must keep the
      // per-dialogue lock until it finishes: releasing it here would let a
      // second prompt start in parallel and race on the persisted history.
      closed = true;
      stopKeepalive();
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      keepalive = setInterval(() => {
        if (closed || !controllerRef) return;
        try {
          controllerRef.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          closed = true;
          stopKeepalive();
        }
      }, KEEPALIVE_MS);

      (async () => {
        try {
          const result = team
            ? await runTeamDialoguePrompt({
                dialogueId: id,
                text,
                team: prepared.team,
                openChild: prepared.openChild,
                getPolicy: prepared.getPolicy,
                onEvent: (event) => send(event),
                log: prepared.log,
              })
            : await runAcpDialoguePrompt({
                dialogueId: id,
                text,
                openChild: prepared.openChild,
                modelCatalog: prepared.modelCatalog,
                resolveSkill: prepared.resolveSkill,
                policy: prepared.policy,
                onEvent: (event) => send(event),
                log: prepared.log,
              });
          // AcpAgentServer persists the finished turn without awaiting the
          // write before replying; give that SQLite upsert a beat to land so an
          // immediate refresh already sees the stored messages.
          await new Promise((resolve) => setTimeout(resolve, 150));
          send({ type: "done", stopReason: result?.stopReason || "end_turn" });
        } catch (err) {
          send({ type: "error", message: String(err?.message || err) });
        } finally {
          release();
          if (!closed) {
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
          }
        }
      })();
    },
    cancel() {
      // Let the running turn finish and persist instead of discarding work when
      // a browser tab closes; the child is disposed in runAcpDialoguePrompt.
      // The lock is released by the turn's own finally, never here.
      closed = true;
      stopKeepalive();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
