import { NextResponse } from "next/server";
import { jobStatus, submitJob } from "@/lib/hostRunner/jobs";
import { HostRunnerConfigError } from "@/lib/hostRunner/config";

export const dynamic = "force-dynamic";

/**
 * GET /api/host-runner/jobs?id=<jobId> — poll a queued/running/finished job.
 *
 * Same visibility rule as the MCP plugin's `hostrunner_status`: the result
 * only exists because the host daemon wrote it into the read-only `out`
 * mount, so what is returned here is what actually ran on the host.
 */
export async function GET(request) {
  const id = new URL(request.url).searchParams.get("id") || "";
  try {
    return NextResponse.json(await jobStatus(id));
  } catch (error) {
    if (error instanceof HostRunnerConfigError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("[host-runner] job status failed:", error);
    return NextResponse.json(
      { error: "failed to read job status" },
      { status: 500 },
    );
  }
}
