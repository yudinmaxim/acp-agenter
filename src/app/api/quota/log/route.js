import { NextResponse } from "next/server";
import {
  appendQuotaLog,
  clearQuotaLog,
  getQuotaLog,
} from "@/lib/db/repos/quotaLogRepo";
import { normalizeQuotaLogPayload } from "@/shared/utils/quotaLog";

export const dynamic = "force-dynamic";

/**
 * Quota log written by the header chips.
 *
 * The proxy in `src/proxy.js` already gates every `/api/*` route behind the
 * dashboard session, so no extra guard is needed here.
 */

export async function GET() {
  try {
    return NextResponse.json(await getQuotaLog());
  } catch (error) {
    console.error("[quota-log] read failed:", error);
    return NextResponse.json({ error: "Failed to read the quota log" }, { status: 500 });
  }
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be JSON" }, { status: 400 });
  }
  const payload = normalizeQuotaLogPayload(body);
  if (!payload) {
    return NextResponse.json(
      { error: "Nothing to log: send readings or alerts with an id, a kind and percentages" },
      { status: 400 },
    );
  }
  try {
    const merged = await appendQuotaLog(payload);
    return NextResponse.json({ ok: true, counts: { readings: merged.readings.length, alerts: merged.alerts.length } });
  } catch (error) {
    console.error("[quota-log] append failed:", error);
    return NextResponse.json({ error: "Failed to append to the quota log" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    return NextResponse.json({ ok: true, ...(await clearQuotaLog()) });
  } catch (error) {
    console.error("[quota-log] clear failed:", error);
    return NextResponse.json({ error: "Failed to clear the quota log" }, { status: 500 });
  }
}
