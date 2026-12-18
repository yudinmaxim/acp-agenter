import { NextResponse } from "next/server";
import { readMemoryMetrics, resetMemoryMetrics } from "@/lib/memory/metrics.js";

export const dynamic = "force-dynamic";

// /api/project-memory/metrics
//   GET    → { totals, byDay, lastAt }
//   DELETE → reset the counters
// The proxy gates every /api/* route behind the dashboard session.

export async function GET() {
  try {
    return NextResponse.json(await readMemoryMetrics());
  } catch (error) {
    console.error("[memory-metrics] read failed:", error);
    return NextResponse.json({ error: "Failed to read memory metrics" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    return NextResponse.json({ ok: true, ...(await resetMemoryMetrics()) });
  } catch (error) {
    console.error("[memory-metrics] reset failed:", error);
    return NextResponse.json({ error: "Failed to reset memory metrics" }, { status: 500 });
  }
}
