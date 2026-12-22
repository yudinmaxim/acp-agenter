"use client";

/**
 * Quota log viewer.
 *
 * The header chips fetch every provider's limits once a minute; the store
 * keeps the changes of those readings (and the danger alerts) in the database
 * through `/api/quota/log`. This card is the window into that log: what was
 * received, when, and which drops were flagged as dangerous.
 */

import { useEffect, useState } from "react";
import { Button, Card, ConfirmModal, Select } from "@/shared/components";
import { getQuotaColors } from "@/shared/utils/quota";
import { formatQuotaAlert, quotaEntryLabel } from "@/shared/utils/quotaLog";
import { useQuotaStore } from "@/store/quotaStore";
import QuotaUsageChart from "./QuotaUsageChart";

const COLLAPSED_ROWS = 20;

function formatTime(at) {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleString();
}

function ReadingRow({ entry }) {
  const colors = getQuotaColors(entry.remaining);
  return (
    <div
      className="flex items-center gap-2 border-b border-border-subtle/60 py-1.5 text-xs last:border-b-0"
      title={entry.resetAt ? `Окно сбрасывается: ${formatTime(entry.resetAt)}` : undefined}
    >
      <span className="w-36 shrink-0 tabular-nums text-text-muted">{formatTime(entry.at)}</span>
      <span className="min-w-0 flex-1 truncate text-text-main">{quotaEntryLabel(entry) || entry.id}</span>
      <span className={`shrink-0 font-medium tabular-nums ${colors.text}`}>
        {entry.spent}% <span className="text-text-muted">/</span> {entry.remaining}%
      </span>
    </div>
  );
}

export default function QuotaLogCard() {
  const clearLog = useQuotaStore((s) => s.clearLog);
  const [log, setLog] = useState({ readings: [], alerts: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  // "all" is a real option, not the disabled placeholder: the operator must be
  // able to go back to the full log after filtering.
  const [providerFilter, setProviderFilter] = useState("all");
  // The effect does the fetch itself (react-hooks/set-state-in-effect rejects
  // calling a setState-heavy helper from an effect body); «Обновить» only
  // bumps the key from an event handler, where setting `loading` is fine.
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/quota/log", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setLog({
          readings: Array.isArray(body?.readings) ? body.readings : [],
          alerts: Array.isArray(body?.alerts) ? body.alerts : [],
        });
        setError("");
      } catch (err) {
        if (!cancelled) setError(err?.message || "Не удалось загрузить журнал");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const refresh = () => {
    setLoading(true);
    setRefreshKey((value) => value + 1);
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      await clearLog();
      setLog({ readings: [], alerts: [] });
      setShowAll(false);
      setConfirmClear(false);
    } finally {
      setClearing(false);
    }
  };

  // One filter drives both lists: the provider is the unit the operator
  // thinks in ("what did Codex do?"), and the counts say where the volume is.
  const providerCounts = new Map();
  for (const entry of [...log.readings, ...log.alerts]) {
    if (!entry?.provider) continue;
    providerCounts.set(entry.provider, (providerCounts.get(entry.provider) || 0) + 1);
  }
  const providerOptions = [
    { value: "all", label: "Все провайдеры" },
    ...[...providerCounts.keys()]
      .sort()
      .map((provider) => ({ value: provider, label: `${provider} (${providerCounts.get(provider)})` })),
  ];
  const matchesProvider = (entry) => providerFilter === "all" || entry.provider === providerFilter;
  const readings = log.readings.filter(matchesProvider);
  const alerts = log.alerts.filter(matchesProvider);
  const rows = showAll ? readings : readings.slice(0, COLLAPSED_ROWS);

  return (
    <Card
      title="Журнал лимитов"
      subtitle="Показания бейджей лимитов из хедера с датой и временем получения. Записываются только изменения."
      icon="history"
      action={
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" icon="refresh" onClick={refresh} loading={loading}>
            Обновить
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon="delete"
            onClick={() => setConfirmClear(true)}
            disabled={!log.readings.length && !log.alerts.length}
          >
            Очистить
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {error && <p className="text-xs text-red-500">{error}</p>}

        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e?.target?.value ?? e)}
            options={providerOptions}
            className="w-56"
            placeholder="Все провайдеры"
          />
          <span className="text-xs text-text-muted">
            {readings.length} показаний · {alerts.length} предупреждений
          </span>
        </div>

        <section>
          <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted/70">
            Потребление токенов vs измеренный остаток
          </h3>
          <QuotaUsageChart readings={log.readings} providerFilter={providerFilter} />
        </section>

        <section>
          <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted/70">
            Предупреждения
          </h3>
          {alerts.length ? (
            <div className="max-h-40 space-y-1 overflow-y-auto custom-scrollbar">
              {alerts.map((alert, index) => (
                <div
                  key={`${alert.at}-${alert.id}-${alert.kind}-${index}`}
                  className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600 dark:text-amber-400"
                >
                  <span className="material-symbols-outlined text-[16px]">warning</span>
                  <span className="min-w-0 flex-1">{formatQuotaAlert(alert)}</span>
                  <span className="shrink-0 tabular-nums text-text-muted">{formatTime(alert.at)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-text-muted">
              {log.alerts.length ? "Нет предупреждений по этому провайдеру." : "Пока нет — расход в пределах порогов."}
            </p>
          )}
        </section>

        <section>
          <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted/70">
            Показания
          </h3>
          {readings.length ? (
            <>
              <div>
                {rows.map((entry, index) => (
                  <ReadingRow key={`${entry.at}-${entry.id}-${index}`} entry={entry} />
                ))}
              </div>
              {readings.length > COLLAPSED_ROWS && (
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="mt-2 text-xs font-medium text-primary hover:underline"
                >
                  {showAll ? "Свернуть" : `Показать все (${readings.length})`}
                </button>
              )}
            </>
          ) : (
            <p className="text-xs text-text-muted">
              {log.readings.length
                ? "Нет записей по этому провайдеру."
                : "Журнал пуст. Он заполняется, пока открыт дашборд и опрашиваются бейджи лимитов."}
            </p>
          )}
        </section>
      </div>

      <ConfirmModal
        isOpen={confirmClear}
        onClose={() => setConfirmClear(false)}
        onConfirm={handleClear}
        title="Очистить журнал лимитов?"
        message="Записи показаний и предупреждений будут удалены. Текущие значения лимитов это не затрагивает."
        confirmText="Очистить"
        cancelText="Отмена"
        loading={clearing}
      />
    </Card>
  );
}
