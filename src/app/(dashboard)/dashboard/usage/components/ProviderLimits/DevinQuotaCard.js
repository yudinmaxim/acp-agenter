"use client";

/**
 * Devin quota card for the quota page.
 *
 * Devin CLI authenticates from its own credentials file, so there is no DB
 * connection row. The usage route answers the stable virtual id from the
 * GetUserStatus endpoint (percent-based daily/weekly windows + reset times).
 */

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import ProviderIcon from "@/shared/components/ProviderIcon";
import KodaQuotaWidget from "./KodaQuotaWidget";
import { parseQuotaData, REFRESH_INTERVAL_MS } from "./utils";

const VIRTUAL_DEVIN_ID = "devin-cli";

export default function DevinQuotaCard() {
  const [quota, setQuota] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/usage/${VIRTUAL_DEVIN_ID}`, { cache: "no-store" });
      if (!res.ok) return;
      setQuota(await res.json());
    } catch {
      /* keep the last known numbers */
    }
  }, []);

  useEffect(() => {
    Promise.resolve().then(load);
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  if (!quota || (!quota.quotas?.length && !quota.devin)) return null;

  return (
    <Card padding="none" className="min-w-0">
      <div className="px-3 py-2 border-b border-black/10 dark:border-white/10">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 shrink-0 rounded-md flex items-center justify-center overflow-hidden">
            <ProviderIcon
              src="/providers/devin-cli.png"
              alt="devin-cli"
              size={32}
              className="object-contain"
              fallbackText="DV"
            />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-text-primary truncate">Devin</h3>
            <p className="text-xs text-text-muted truncate">Devin Auth · local agent</p>
          </div>
        </div>
      </div>
      <div className="px-2 py-1.5">
        <KodaQuotaWidget koda={quota.devin} quotas={parseQuotaData(VIRTUAL_DEVIN_ID, quota)} />
      </div>
    </Card>
  );
}
