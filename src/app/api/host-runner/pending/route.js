import { NextResponse } from "next/server";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveHostRunnerDirs, HostRunnerConfigError } from "@/lib/hostRunner/config";

export const dynamic = "force-dynamic";

/**
 * GET — requests the host daemon rejected because they are not whitelisted.
 *
 * The daemon publishes them into the read-only `out` mount; nothing here can
 * approve them. Approval is a password-signed whitelist edit through
 * /api/host-runner/config, so an agent in this container cannot self-approve.
 */
export async function GET() {
  try {
    const { outDir } = resolveHostRunnerDirs();
    const dir = path.join(outDir, "approvals");
    let names = [];
    try {
      names = (await fsp.readdir(dir)).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const requests = await Promise.all(
      names.map(async (name) => {
        try {
          const data = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8"));
          return data && typeof data === "object" && data.kind === "approval_request" ? data : null;
        } catch {
          return null;
        }
      }),
    );
    return NextResponse.json(
      { available: true, requests: requests.filter(Boolean).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof HostRunnerConfigError) {
      return NextResponse.json({ available: false, requests: [], error: error.message }, { status: 422 });
    }
    return NextResponse.json({ available: false, requests: [], error: "failed to read approval requests" }, { status: 500 });
  }
}
