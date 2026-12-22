"use client";

/**
 * Token decomposition for the stats page.
 *
 * UsageChart shows one number per bucket; this card splits it: total tokens
 * as bars, with cached-read tokens and memory-subsystem tokens (embedding
 * calls tagged endpoint "memory-*", which bypass /v1/embeddings) as lines.
 * The KPI chips answer "how much of the bill is cache hits vs memory work".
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
import Card from "@/shared/components/Card";

const HOUR = 3600000;
const DAY = 86400000;

function bucketMsFor(period) {
  return period === "30d" || period === "60d" || period === "all" ? DAY : HOUR;
}

function axisLabel(t, period) {
  const d = new Date(t);
  if (period === "today" || period === "24h") {
    return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

const fmtTokens = (n) => {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n || 0));
};

export default function TokenBreakdownChart({ period }) {
  const [series, setSeries] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/usage/series?period=${encodeURIComponent(period)}`, { cache: "no-store" });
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
  }, [period]);

  const chartData = useMemo(
    () =>
      (series || []).map((b) => ({
        t: b.t,
        label: axisLabel(b.t, period),
        tokens: b.tokens,
        promptTokens: b.promptTokens,
        cached: b.cachedTokens,
        memory: b.memoryTokens,
        requests: b.requests,
        memoryRequests: b.memoryRequests,
      })),
    [series, period],
  );

  const totals = useMemo(
    () =>
      chartData.reduce(
        (acc, d) => ({
          tokens: acc.tokens + d.tokens,
          prompt: acc.prompt + d.promptTokens,
          cached: acc.cached + d.cached,
          memory: acc.memory + d.memory,
          memoryRequests: acc.memoryRequests + d.memoryRequests,
          requests: acc.requests + d.requests,
        }),
        { tokens: 0, prompt: 0, cached: 0, memory: 0, memoryRequests: 0, requests: 0 },
      ),
    [chartData],
  );

  const cacheShare = totals.prompt > 0 ? Math.round((totals.cached / totals.prompt) * 100) : null;
  const memoryShare = totals.tokens > 0 ? Math.round((totals.memory / totals.tokens) * 100) : null;
  const hasData = totals.tokens > 0;

  const chips = [
    ["Всего токенов", fmtTokens(totals.tokens)],
    ["Из кэша", cacheShare != null ? `${cacheShare}%` : "—"],
    ["Память (embed)", totals.memory ? `${fmtTokens(totals.memory)} (${memoryShare}%)` : "0"],
    ["Запросов памяти", totals.memoryRequests || "0"],
  ];

  return (
    <Card
      title="Декомпозиция токенов"
      subtitle="Свежие vs закэшированные токены и расход подсистемы памяти (embedding-вызовы)"
      className="flex min-w-0 flex-col gap-3 p-3 sm:p-4"
    >
      {loading ? (
        <div className="flex h-48 items-center justify-center text-sm text-text-muted">Loading…</div>
      ) : !hasData ? (
        <div className="flex h-48 items-center justify-center text-sm text-text-muted">
          No token data for this period
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {chips.map(([label, value]) => (
              <div key={label} className="rounded-lg bg-surface-2 px-3 py-1.5">
                <span className="text-sm font-semibold tabular-nums text-text-main">{value}</span>
                <span className="ml-1.5 text-xs text-text-muted">{label}</span>
              </div>
            ))}
          </div>
          <ResponsiveContainer width="100%" height={200}>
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
                tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
                tickLine={false}
                axisLine={false}
                tickFormatter={fmtTokens}
                width={50}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: "var(--color-bg)",
                  border: "1px solid var(--color-border)",
                  borderRadius: "8px",
                  fontSize: "12px",
                }}
                formatter={(value, name) => {
                  if (name === "tokens") return [fmtTokens(value), "Всего токенов"];
                  if (name === "cached") return [fmtTokens(value), "Из кэша"];
                  if (name === "memory") return [fmtTokens(value), "Память (embed)"];
                  return [value, name];
                }}
                labelFormatter={(label, payload) => {
                  const p = payload?.[0]?.payload;
                  return p ? `${label} · запросов: ${p.requests}` : label;
                }}
              />
              <Bar dataKey="tokens" fill="#6366f1" radius={[2, 2, 0, 0]} maxBarSize={bucketMsFor(period) === DAY ? 18 : 10} />
              <Line type="monotone" dataKey="cached" stroke="#10b981" strokeWidth={2} dot={false} connectNulls />
              <Line type="monotone" dataKey="memory" stroke="#a855f7" strokeWidth={2} dot={false} connectNulls />
            </ComposedChart>
          </ResponsiveContainer>
          <p className="text-xs text-text-muted">
            Столбцы — все токены (включая memory-embedding), зелёная линия — прочитано из кэша,
            фиолетовая — embedding-вызовы памяти. Инъецируемый блок [Relevant memory] входит в
            prompt-токены агентских запросов и отдельно не выделяется.
          </p>
        </>
      )}
    </Card>
  );
}

TokenBreakdownChart.propTypes = {
  period: PropTypes.string.isRequired,
};
