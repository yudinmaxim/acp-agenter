import { NextResponse } from "next/server";
import { getUsageSeries } from "@/lib/usageDb";

const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "60d", "all"]);

/**
 * Token-consumption series for one provider/connection, bucketed for overlay
 * with quota-remainder readings. `connectionId` narrows to a single account;
 * omit it to aggregate every connection of the provider.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "24h";
    if (!VALID_PERIODS.has(period)) {
      return NextResponse.json({ error: "Invalid period" }, { status: 400 });
    }
    const provider = searchParams.get("provider") || null;
    const connectionId = searchParams.get("connectionId") || null;
    const data = await getUsageSeries({ period, provider, connectionId });
    return NextResponse.json(data);
  } catch (error) {
    console.error("[API] Failed to get usage series:", error);
    return NextResponse.json({ error: "Failed to fetch usage series" }, { status: 500 });
  }
}
