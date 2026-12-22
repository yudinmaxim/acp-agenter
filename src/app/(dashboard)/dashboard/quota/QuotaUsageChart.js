"use client";

/**
 * Consumption-vs-remainder chart for the quota log.
 *
 * Two series on shared time buckets: bars are tokens actually consumed
 * (usageHistory, filtered to the selected quota entry's provider/connection)
 * and the line is the measured quota remainder from the log readings,
 * forward-filled between polls. The gap between "tokens we sent" and "quota
 * the provider says is left" is exactly what this chart is for.
 */

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Select } from "@/shared/components";
import { quotaEntryLabel } from "@/shared/utils/quotaLog";

const PERIODS = [
  { value: "24h", label: "24ч" },
  { value: "7d", label: "7д" },
  { value: "30d", label: "30д" },
];

const HOUR = 3600000;
const DAY = 86400000;

function bucketMsFor(period) {
  return period === "30d" ? DAY : HOUR;
}

function axisLabel(t, period) {
  const d = new Date(t);
  if (period === "24h") {
    return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const fmtTokens = (n) => {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n || 0));
};

/** Connection id is the prefix of the chip id (`<connectionId>:<scale>`). */
function connectionIdOf(entryId) {
  const idx = String(entryId || "").indexOf(":");
  return idx > 0 ? String(entryId).slice(0, idx) : null;
}

export default function QuotaUsageChart({ readings, providerFilter }) {
  const [period, setPeriod] = useState("24h");
  const [entryId, setEntryId] = useState("");
  const [series, setSeries] = useState(null);
  const [loading, setLoading] = useState(false);

  // Distinct quota scales seen in the log, newest reading first. The parent
  // provider filter is honoured so the selector matches the table below.
  const entries = useMemo(() => {
    const byId = new Map();
    for (const r of readings) {
      if (!r?.id) continue;
      if (providerFilter !== "all" && r.provider !== providerFilter) continue;
      const prev = byId.get(r.id);
      if (!prev || Date.parse(r.at) > Date.parse(prev.at)) byId.set(r.id, r);
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }, [readings, providerFilter]);

  // The effective selection is derived, not synced: the user's pick wins
  // while it exists in the filtered list, otherwise the freshest entry.
  const selectedId = entries.some((e) => e.id === entryId) ? entryId : entries[0]?.id || "";
  const selected = entries.find((e) => e.id === selectedId) || null;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!selected) {
        setSeries(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      const params = new URLSearchParams({ period });
      if (selected.provider) params.set("provider", selected.provider);
      const connId = connectionIdOf(selected.id);
      if (connId) params.set("connectionId", connId);
      try {
        const res = await fetch(`/api/usage/series?${params}`, { cache: "no-store" });
        const data = res.ok ? await res.json() : [];
        if (!cancelled) setSeries(Array.isArray(data) ? data : []);
      } catch {
        if (!cancelled) setSeries([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `selected` is a stable reference from the memoised entries list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, period]);

  // Merge tokens and remainder readings onto the API buckets. Readings are
  // forward-filled: a poll at 12:07 describes the window until the next one.
  const chartData = useMemo(() => {
    if (!series?.length) return [];
    const bucketMs = bucketMsFor(period);
    const own = readings
      .filter((r) => r?.id === selectedId && Number.isFinite(Date.parse(r.at)))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let cursor = 0;
    let remaining = null;
    return series.map((b) => {
      const bucketEnd = b.t + bucketMs;
      while (cursor < own.length && Date.parse(own[cursor].at) < bucketEnd) {
        remaining = own[cursor].remaining;
        cursor += 1;
      }
      return {
        t: b.t,
        label: axisLabel(b.t, period),
        tokens: b.tokens,
        promptTokens: b.promptTokens,
        completionTokens: b.completionTokens,
        cachedTokens: b.cachedTokens,
        contextAvg: b.requests ? Math.round(b.promptTokens / b.requests) : null,
        requests: b.requests,
        remaining,
      };
    });
  }, [series, readings, selectedId, period]);

  const hasTokens = chartData.some((d) => d.tokens > 0);
  const hasRemaining = chartData.some((d) => d.remaining != null);
  const hasCached = chartData.some((d) => d.cachedTokens > 0);

  // Period totals for the footer: cache hit share and the average context
  // ("memory") each request carried — the two efficiency numbers the raw
  // token bars alone do not show.
  const totals = chartData.reduce(
    (acc, d) => ({
      tokens: acc.tokens + d.tokens,
      prompt: acc.prompt + d.promptTokens,
      cached: acc.cached + d.cachedTokens,
      requests: acc.requests + d.requests,
    }),
    { tokens: 0, prompt: 0, cached: 0, requests: 0 },
  );
  // cached is a subset of prompt (canonicalizeUsage folds cache reads into
  // prompt_tokens), so the share is cached/prompt, not cached/(prompt+cached).
  const cacheShare = totals.prompt > 0
    ? Math.round((totals.cached / totals.prompt) * 100)
    : null;
  const avgContext = totals.requests ? Math.round(totals.prompt / totals.requests) : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={selectedId}
          onChange={(e) => setEntryId(e?.target?.value ?? e)}
          options={entries.map((e) => ({
            value: e.id,
            label: `${quotaEntryLabel(e) || e.id} — остаток ${e.remaining}%`,
          }))}
          className="w-80"
          placeholder="Выберите шкалу квоты"
          disabled={!entries.length}
        />
        <div
          className="grid w-auto items-center gap-1 rounded-lg border border-border bg-bg-subtle p-1"
          style={{ gridTemplateColumns: `repeat(${PERIODS.length}, minmax(0, 1fr))` }}
        >
          {PERIODS.map((p) => (
            <button
              key={p.value}
              type="button"
              onClick={() => setPeriod(p.value)}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${period === p.value ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text hover:bg-bg-hover"}`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {!entries.length ? (
        <p className="text-xs text-text-muted">
          Нет показаний для графика — журнал пуст или отфильтрован по другому провайдеру.
        </p>
      ) : loading ? (
        <div className="flex h-48 items-center justify-center text-sm text-text-muted">Загрузка…</div>
      ) : !hasTokens && !hasRemaining ? (
        <div className="flex h-48 items-center justify-center text-sm text-text-muted">
          Нет данных за период
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={220}>
          <ComposedChart data={chartData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.1} />
            <XAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
              tickLine={false}
              axisLine={false}
              interval="preserveStartEnd"
              minTickGap={40}
            />
            <YAxis
              yAxisId="tokens"
              tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
              tickLine={false}
              axisLine={false}
              tickFormatter={fmtTokens}
              width={45}
            />
            <YAxis
              yAxisId="remaining"
              orientation="right"
              domain={[0, 100]}
              tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
              tickLine={false}
              axisLine={false}
              tickFormatter={(v) => `${v}%`}
              width={40}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: "var(--color-bg)",
                border: "1px solid var(--color-border)",
                borderRadius: "8px",
                fontSize: "12px",
              }}
              formatter={(value, name) => {
                if (name === "tokens") return [fmtTokens(value), "Токены"];
                if (name === "cachedTokens") return [fmtTokens(value), "Из кэша"];
                if (name === "remaining") {
                  return value == null ? ["—", "Остаток"] : [`${value}%`, "Остаток квоты"];
                }
                return [value, name];
              }}
              labelFormatter={(label, payload) => {
                const p = payload?.[0]?.payload;
                if (!p) return label;
                const parts = [`${label} · запросов: ${p.requests}`];
                if (p.contextAvg != null) parts.push(`контекст ~${fmtTokens(p.contextAvg)}`);
                return parts.join(" · ");
              }}
            />
            <Bar yAxisId="tokens" dataKey="tokens" fill="#6366f1" radius={[2, 2, 0, 0]} maxBarSize={period === "30d" ? 18 : 10} />
            {hasCached && (
              <Line
                yAxisId="tokens"
                type="monotone"
                dataKey="cachedTokens"
                stroke="#10b981"
                strokeWidth={2}
                dot={false}
                connectNulls
              />
            )}
            <Line
              yAxisId="remaining"
              type="stepAfter"
              dataKey="remaining"
              stroke="#f59e0b"
              strokeWidth={2}
              dot={false}
              connectNulls
            />
          </ComposedChart>
        </ResponsiveContainer>
      )}
      {selected && !loading && (
        <p className="text-xs text-text-muted">
          Столбцы — токены из журнала использования ({selected.provider}
          {connectionIdOf(selected.id) ? ` · ${connectionIdOf(selected.id).slice(0, 8)}` : ""}),
          зелёная линия — прочитано из кэша, янтарная — измеренный остаток квоты.
          {totals.requests > 0 && (
            <>
              {" "}За период: {fmtTokens(totals.tokens)} токенов в {totals.requests} запросах
              {cacheShare != null && `, из кэша ${cacheShare}%`}
              {avgContext != null && `, контекст ~${fmtTokens(avgContext)} токенов на запрос`}
              .
            </>
          )}
        </p>
      )}
    </div>
  );
}

QuotaUsageChart.propTypes = {
  readings: PropTypes.array,
  providerFilter: PropTypes.string,
};
