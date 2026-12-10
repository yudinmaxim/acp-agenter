import { NextResponse } from "next/server";
import { getHostRunnerStatus } from "@/lib/hostRunner/status";

export const dynamic = "force-dynamic";

/**
 * GET — daemon liveness, whitelist summary and queue mount state.
 *
 * Read-only and unauthenticated beyond the dashboard session, same as
 * `/api/host-runner/config` GET: everything returned is either published by
 * the daemon into a read-only mount or is directory metadata.
 */
export async function GET() {
  try {
    return NextResponse.json(await getHostRunnerStatus());
  } catch (error) {
    console.error("[host-runner] status failed:", error);
    return NextResponse.json(
      { error: "failed to read host-runner status" },
      { status: 500 },
    );
  }
}
