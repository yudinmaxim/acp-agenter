"use client";

/**
 * Koda Auth quota card for the quota page.
 *
 * Koda has no DB connection row (local agent, file-based credentials), so it
 * cannot appear in the paginated connection grid. The usage route answers a
 * stable virtual id from the mounted credentials; this card polls it.
 */

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import ProviderIcon from "@/shared/components/ProviderIcon";
import KodaQuotaWidget from "./KodaQuotaWidget";
import { parseQuotaData, REFRESH_INTERVAL_MS } from "./utils";

const VIRTUAL_KODA_ID = "koda-acp";

export default function KodaQuotaCard() {
  const [quota, setQuota] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/usage/${VIRTUAL_KODA_ID}`, { cache: "no-store" });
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

  if (!quota || (!quota.quotas?.length && !quota.koda)) return null;

  return (
    <Card padding="none" className="min-w-0">
      <div className="px-3 py-2 border-b border-black/10 dark:border-white/10">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 shrink-0 rounded-md flex items-center justify-center overflow-hidden">
            <ProviderIcon
              src="/providers/koda-acp.png"
              alt="koda-acp"
              size={32}
              className="object-contain"
              fallbackText="KD"
            />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-text-primary truncate">Koda</h3>
            <p className="text-xs text-text-muted truncate">Koda Auth · local agent</p>
          </div>
        </div>
      </div>
      <div className="px-2 py-1.5">
        <KodaQuotaWidget koda={quota.koda} quotas={parseQuotaData(VIRTUAL_KODA_ID, quota)} />
      </div>
    </Card>
  );
}
