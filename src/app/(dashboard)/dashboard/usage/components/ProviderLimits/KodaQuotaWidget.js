"use client";

/**
 * Koda Auth limits card.
 *
 * Koda reports model groups (koda-base daily, koda-pro monthly, …) from
 * auth.kodacode.ru/account/limits. The rows come through parseQuotaData;
 * this widget only adds the account context the table cannot show — plan,
 * cached-snapshot marker and the next reset.
 */

import PropTypes from "prop-types";
import QuotaTable from "./QuotaTable";

function formatReset(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function KodaQuotaWidget({ koda, quotas }) {
  const plan = koda?.plan || koda?.tier || "unknown";
  const reset = formatReset(koda?.nextRefresh);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-text-muted">
        <span className="material-symbols-outlined text-[14px]">workspace_premium</span>
        <span>{plan}</span>
        {koda?.tier && koda.tier !== plan && <span>· {koda.tier}</span>}
        {koda?.cached && <span>· saved snapshot</span>}
        {koda?.blocked && <span className="text-red-500">· blocked</span>}
      </div>
      <QuotaTable quotas={quotas} compact sortMode="default" />
      {reset && <p className="text-[10px] text-text-muted">Next reset: {reset}</p>}
    </div>
  );
}

KodaQuotaWidget.propTypes = {
  koda: PropTypes.object,
  quotas: PropTypes.array,
};
