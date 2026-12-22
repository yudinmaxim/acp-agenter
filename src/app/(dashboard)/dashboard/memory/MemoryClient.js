"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge, Button, Card, ConfirmModal, Input, Select, Toggle } from "@/shared/components";
import {
  ALL_MEMORY_KINDS,
  MEMORY_KIND_DESCRIPTIONS,
  PROJECT_MEMORY_KINDS,
  MEMORY_SCOPES,
} from "@/shared/constants/memory.js";

const CUSTOM_PROJECT = "__custom__";

const KIND_VARIANTS = {
  note: "default",
  fact: "info",
  decision: "primary",
  gotcha: "warning",
  todo: "warning",
  structure: "success",
  turn: "default",
};

const DECISION_VARIANTS = {
  proposed: "warning",
  accepted: "success",
  rejected: "error",
  superseded: "default",
};

const kindOptions = [
  { value: "", label: "All kinds" },
  ...ALL_MEMORY_KINDS.map((kind) => ({ value: kind, label: kind })),
];

const scopeOptions = [
  { value: "", label: "All scopes" },
  ...MEMORY_SCOPES.map((scope) => ({ value: scope, label: scope })),
];

const addKindOptions = PROJECT_MEMORY_KINDS.map((kind) => ({
  value: kind,
  label: `${kind} — ${MEMORY_KIND_DESCRIPTIONS[kind] || ""}`,
}));

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function rowTitle(row) {
  return row.title || row.content?.slice(0, 80) || `#${row.id}`;
}

export default function MemoryClient() {
  const [projects, setProjects] = useState([]);
  const [projectSel, setProjectSel] = useState("");
  const [customProject, setCustomProject] = useState("");
  const project = projectSel === CUSTOM_PROJECT ? customProject.trim() : projectSel;

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kind, setKind] = useState("");
  const [scope, setScope] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [digest, setDigest] = useState(null);
  const [showDigest, setShowDigest] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addForm, setAddForm] = useState({ kind: "note", title: "", content: "" });
  const [addBusy, setAddBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [cleanupConfirm, setCleanupConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [rowBusy, setRowBusy] = useState({});
  const requestSeq = useRef(0);
  const [embeddingModel, setEmbeddingModel] = useState("");
  const [embeddingStatus, setEmbeddingStatus] = useState(null);
  const [embeddingBusy, setEmbeddingBusy] = useState(false);
  const [embeddingRefresh, setEmbeddingRefresh] = useState(0);
  const [memoryInject, setMemoryInject] = useState(true);
  const [memoryTopK, setMemoryTopK] = useState("3");
  const [memoryMaxChars, setMemoryMaxChars] = useState("1200");
  const [memoryRecallTimeout, setMemoryRecallTimeout] = useState("3000");
  const [metrics, setMetrics] = useState(null);
  const [metricsRefresh, setMetricsRefresh] = useState(0);
  const [metricsBusy, setMetricsBusy] = useState(false);

  // Semantic-search card: the saved model comes from settings, the counters
  // from the embed route for the selected project. Advisory only — a failed
  // request leaves the card as it was.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const statusUrl = project
          ? `/api/project-memory/embed?project=${encodeURIComponent(project)}`
          : "/api/project-memory/embed";
        const [settingsRes, statusRes] = await Promise.all([
          fetch("/api/settings", { cache: "no-store" }),
          fetch(statusUrl, { cache: "no-store" }),
        ]);
        const settings = settingsRes.ok ? await settingsRes.json() : null;
        const status = statusRes.ok ? await statusRes.json() : null;
        if (cancelled) return;
        if (settings) {
          setEmbeddingModel(settings.memoryEmbeddingModel || "");
          setMemoryInject(settings.memoryRelevantInject !== false);
          setMemoryTopK(String(settings.memorySearchTopK ?? 3));
          setMemoryMaxChars(String(settings.memoryRelevantMaxChars ?? 1200));
          setMemoryRecallTimeout(String(settings.memoryRecallTimeoutMs ?? 3000));
        }
        if (status) setEmbeddingStatus(status);
      } catch {
        /* the card is advisory */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [project, embeddingRefresh]);

  // Effectiveness counters. Advisory: a failed read leaves the card hidden.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/project-memory/metrics", { cache: "no-store" });
        const data = res.ok ? await res.json() : null;
        // A failed read falls back to an empty shape: the card renders zeros
        // instead of an endless "Загрузка…".
        if (!cancelled) setMetrics(data || { totals: {}, byDay: {}, lastAt: null });
      } catch {
        if (!cancelled) setMetrics({ totals: {}, byDay: {}, lastAt: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [metricsRefresh]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/project-memory/projects");
        const data = res.ok ? await res.json() : { projects: [] };
        if (!cancelled) setProjects(data.projects || []);
      } catch {
        if (!cancelled) setProjects([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadRows = useCallback(async () => {
    // Yield first: callers invoke this from an effect, and synchronous
    // setState there triggers cascading renders (react-hooks/set-state-in-effect).
    await Promise.resolve();
    if (!project) {
      setRows([]);
      return;
    }
    const seq = ++requestSeq.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ project });
      if (scope) params.set("scope", scope);
      if (kind) {
        if (debouncedQuery) params.set("kinds", kind);
        else params.set("kind", kind);
      }
      params.set("status", showAll ? "" : "active");
      params.set("limit", debouncedQuery ? "50" : "200");
      const url = debouncedQuery
        ? `/api/project-memory/search?q=${encodeURIComponent(debouncedQuery)}&${params}`
        : `/api/project-memory/list?${params}`;
      const res = await fetch(url);
      const data = await res.json();
      if (seq !== requestSeq.current) return;
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setRows(data.results || []);
    } catch (err) {
      if (seq === requestSeq.current) setError(String(err?.message || err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [project, debouncedQuery, kind, scope, showAll]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.resolve();
      if (!cancelled) await loadRows();
    })();
    return () => {
      cancelled = true;
    };
  }, [loadRows]);

  const setRowLoading = (id, value) =>
    setRowBusy((prev) => ({ ...prev, [id]: value }));

  const patchStatus = async (row, status) => {
    setRowLoading(row.id, true);
    try {
      const res = await fetch("/api/project-memory/list", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, status }),
      });
      if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);
      await loadRows();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setRowLoading(row.id, false);
    }
  };

  const removeRow = async () => {
    if (!deleteTarget) return;
    setRowLoading(deleteTarget.id, true);
    try {
      const res = await fetch(`/api/project-memory/list?id=${deleteTarget.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);
      setDeleteTarget(null);
      await loadRows();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setRowLoading(deleteTarget?.id, false);
    }
  };

  const cleanupJunk = async () => {
    setRowBusy((prev) => ({ ...prev, cleanup: true }));
    setNotice("");
    try {
      const res = await fetch("/api/project-memory/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setCleanupConfirm(false);
      setNotice(
        data.removed > 0
          ? `Removed ${data.removed} junk turn${data.removed === 1 ? "" : "s"} (давай/продолжай/кидай коммит…).`
          : "No junk turns found.",
      );
      await loadRows();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setRowBusy((prev) => ({ ...prev, cleanup: false }));
    }
  };

  const rescan = async () => {
    setRowBusy((prev) => ({ ...prev, scan: true }));
    try {
      const res = await fetch("/api/project-memory/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project, force: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadRows();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setRowBusy((prev) => ({ ...prev, scan: false }));
    }
  };

  const toggleDigest = async () => {
    if (showDigest) {
      setShowDigest(false);
      return;
    }
    try {
      const res = await fetch(`/api/project-memory/digest?project=${encodeURIComponent(project)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setDigest(data.digest || "");
      setShowDigest(true);
    } catch (err) {
      setError(String(err?.message || err));
    }
  };

  const submitAdd = async () => {
    if (!project || !addForm.content.trim()) return;
    setAddBusy(true);
    try {
      const res = await fetch("/api/project-memory/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project,
          scope: "project",
          kind: addForm.kind,
          title: addForm.title,
          content: addForm.content,
          source: "dashboard",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setAdding(false);
      setAddForm({ kind: "note", title: "", content: "" });
      await loadRows();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setAddBusy(false);
    }
  };

  const projectOptions = [
    ...projects.map((p) => ({ value: p, label: p })),
    { value: CUSTOM_PROJECT, label: "Custom path…" },
  ];

  const saveEmbeddingModel = async () => {
    setEmbeddingBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          memoryEmbeddingModel: embeddingModel.trim(),
          memoryRelevantInject: memoryInject,
          memorySearchTopK: Number(memoryTopK) || 3,
          memoryRelevantMaxChars: Number(memoryMaxChars) || 1200,
          memoryRecallTimeoutMs: Number(memoryRecallTimeout) || 3000,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setNotice("Embedding model saved");
      setEmbeddingRefresh((v) => v + 1);
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setEmbeddingBusy(false);
    }
  };

  const reindexEmbeddings = async () => {
    setEmbeddingBusy(true);
    try {
      const res = await fetch("/api/project-memory/embed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(project ? { project } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setNotice(`Embedded ${data.embedded}/${data.scanned} (failed: ${data.failed})`);
      setEmbeddingRefresh((v) => v + 1);
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setEmbeddingBusy(false);
    }
  };

  const resetMetrics = async () => {
    setMetricsBusy(true);
    try {
      const res = await fetch("/api/project-memory/metrics", { method: "DELETE" });
      if (res.ok) setMetricsRefresh((v) => v + 1);
    } finally {
      setMetricsBusy(false);
    }
  };

  const totals = metrics?.totals || {};
  const metricCells = [
    ["Поисков памяти", totals.searchCalls],
    ["Пустых результатов", totals.searchEmpty],
    ["Semantic-запросов", totals.searchSemantic],
    ["Hybrid-мерджей", totals.hybridMerges],
    ["[Relevant memory]", totals.relevantInjected],
    ["Fallback по дедлайну", totals.relevantFallbacks],
    ["Кэш-хитов recall", totals.relevantCacheHits],
    ["MCP search", totals.mcpSearch],
    ["MCP remember", totals.mcpRemember],
    ["MCP digest", totals.mcpDigest],
    ["MCP correct", totals.mcpCorrect],
    ["Записей в память", totals.writes],
    ["Коррекций", totals.corrections],
    ["Ходов сохранено", totals.turnsHarvested],
  ];

  // Derived efficiency ratios — the counters alone do not say whether memory
  // earns its keep; these do.
  const num = (v) => Number(v) || 0;
  const pct = (part, total) => {
    const t = num(total);
    return t ? Math.round((num(part) / t) * 100) : null;
  };
  const searchCalls = num(totals.searchCalls);
  const injections = num(totals.relevantInjected) + num(totals.relevantCacheHits);
  const injectionDenominator = injections + num(totals.relevantSkipped);
  const mcpCalls =
    num(totals.mcpSearch) + num(totals.mcpRemember) + num(totals.mcpDigest) + num(totals.mcpCorrect);
  const kpis = [
    ["Поиск попал в карточки", pct(Math.max(0, searchCalls - num(totals.searchEmpty)), searchCalls), "%"],
    ["Semantic-доля поиска", pct(totals.searchSemantic, searchCalls), "%"],
    ["Промптов с инъекцией", pct(injections, injectionDenominator), "%"],
    ["MCP-вызовов памяти", mcpCalls, ""],
    ["Записей памяти", num(totals.writes), ""],
    ["Ходов в память", num(totals.turnsHarvested), ""],
  ].filter(([, v]) => v !== null);

  // Daily activity from the persisted byDay buckets (30 days kept), zero-
  // filled so the chart shows quiet days instead of compressing them away.
  // Buckets are keyed by UTC date (toISOString), so the sequence is walked in
  // UTC too — parsing the keys as local dates shifts them for non-UTC zones.
  const dailyData = useMemo(() => {
    const byDay = metrics?.byDay || {};
    const days = Object.keys(byDay).sort();
    if (!days.length) return [];
    const parseDay = (key) => {
      const [y, m, d] = key.split("-").map(Number);
      return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
    };
    const first = parseDay(days[0]);
    const last = parseDay(days[days.length - 1]);
    const out = [];
    for (let t = first; t <= last; t += 86400000) {
      const key = new Date(t).toISOString().slice(0, 10);
      const b = byDay[key] || {};
      out.push({
        day: `${key.slice(8, 10)}.${key.slice(5, 7)}`,
        searches: num(b.searchCalls),
        injections: num(b.relevantInjected) + num(b.relevantCacheHits),
        writes: num(b.writes),
        mcp: num(b.mcpSearch) + num(b.mcpRemember) + num(b.mcpDigest) + num(b.mcpCorrect),
      });
    }
    return out;
  }, [metrics]);

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-text-main">Project Memory</h1>
        <p className="mt-1 text-sm text-text-muted">
          Durable facts, decisions, gotchas and the scanner structure map, per project.
          This is the same memory ACP agents see in their prompt digest.
        </p>
      </div>

      <Card>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="sm:col-span-2">
            <Select
              label="Project"
              value={projectSel}
              onChange={(e) => setProjectSel(e?.target?.value ?? e)}
              options={projectOptions}
              placeholder="Select a project"
            />
          </div>
          {projectSel === CUSTOM_PROJECT && (
            <div className="sm:col-span-2">
              <Input
                label="Project root"
                value={customProject}
                onChange={(e) => setCustomProject(e?.target?.value ?? e)}
                placeholder="/path/to/project"
              />
            </div>
          )}
          <Input
            label="Search"
            icon="search"
            value={query}
            onChange={(e) => setQuery(e?.target?.value ?? e)}
            placeholder="Full-text search…"
          />
          <Select
            label="Kind"
            value={kind}
            onChange={(e) => setKind(e?.target?.value ?? e)}
            options={kindOptions}
          />
          <Select
            label="Scope"
            value={scope}
            onChange={(e) => setScope(e?.target?.value ?? e)}
            options={scopeOptions}
          />
          <div className="flex items-end pb-1">
            <Toggle
              checked={showAll}
              onChange={setShowAll}
              label="Show archived / non-active"
            />
          </div>
        </div>
      </Card>

      <Card
        title="Semantic search"
        subtitle="Embedding-модель для vector-поиска по памяти. Пусто — работает только FTS."
      >
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[280px] flex-1">
            <Input
              label="Embedding model (provider/model)"
              value={embeddingModel}
              onChange={(e) => setEmbeddingModel(e?.target?.value ?? e)}
              placeholder="openai/text-embedding-3-small"
            />
          </div>
          <Button onClick={saveEmbeddingModel} loading={embeddingBusy}>
            Save
          </Button>
          <Button
            variant="secondary"
            size="md"
            icon="sync"
            onClick={reindexEmbeddings}
            disabled={embeddingBusy || !embeddingModel}
          >
            Reindex
          </Button>
          {embeddingStatus && (
            <p className="pb-2 text-xs text-text-muted">
              Indexed: {embeddingStatus.current}/{embeddingStatus.total}
              {embeddingStatus.model ? ` · ${embeddingStatus.model}` : " · model not set"}
            </p>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div className="pb-1">
            <Toggle
              checked={memoryInject}
              onChange={setMemoryInject}
              label="Автоподстановка в промпт"
            />
          </div>
          <div className="w-24">
            <Input label="Top-K" value={memoryTopK} onChange={(e) => setMemoryTopK(e?.target?.value ?? e)} />
          </div>
          <div className="w-36">
            <Input label="Лимит символов" value={memoryMaxChars} onChange={(e) => setMemoryMaxChars(e?.target?.value ?? e)} />
          </div>
          <div className="w-40">
            <Input label="Recall timeout, мс" value={memoryRecallTimeout} onChange={(e) => setMemoryRecallTimeout(e?.target?.value ?? e)} />
          </div>
        </div>
        <p className="mt-2 text-xs text-text-muted">
          Например <code className="font-mono">openai/text-embedding-3-small</code> или{" "}
          <code className="font-mono">gemini/gemini-embedding-001</code>. Новая память
          индексируется в фоне; если провайдер недоступен, поиск падает обратно на FTS.
          При включённой автоподстановке top-K релевантных карточек добавляются в промпт
          агента отдельным блоком <code className="font-mono">[Relevant memory]</code>{" "}
          (нужна embedding-модель; выключено — блок не добавляется).
        </p>
      </Card>

      <Card
        title="Эффективность памяти"
        subtitle="Счётчики событий памяти: поиски, semantic/hybrid, инъекции, MCP-вызовы, записи."
        action={
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              icon="refresh"
              onClick={() => setMetricsRefresh((v) => v + 1)}
              disabled={metricsBusy}
            >
              Обновить
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="restart_alt"
              onClick={resetMetrics}
              loading={metricsBusy}
            >
              Сбросить
            </Button>
          </div>
        }
      >
        {metrics ? (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {metricCells.map(([label, value]) => (
                <div key={label} className="rounded-lg bg-surface-2 px-3 py-2">
                  <div className="text-lg font-semibold tabular-nums text-text-main">{Number(value) || 0}</div>
                  <div className="text-xs text-text-muted">{label}</div>
                </div>
              ))}
            </div>
            {kpis.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {kpis.map(([label, value, suffix]) => (
                  <span
                    key={label}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface-2 px-2.5 py-1 text-xs text-text-muted"
                  >
                    <span className="font-semibold tabular-nums text-text-main">
                      {typeof value === "number" ? value.toLocaleString("ru-RU") : value}
                      {suffix}
                    </span>
                    {label}
                  </span>
                ))}
              </div>
            )}
            {dailyData.length > 0 && (
              <div className="mt-4">
                <div className="mb-1 text-xs font-medium text-text-muted">Активность по дням</div>
                <ResponsiveContainer width="100%" height={180}>
                  <BarChart data={dailyData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }} barCategoryGap="20%">
                    <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.1} vertical={false} />
                    <XAxis
                      dataKey="day"
                      tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
                      tickLine={false}
                      axisLine={false}
                      interval="preserveStartEnd"
                      minTickGap={30}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
                      tickLine={false}
                      axisLine={false}
                      width={32}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "var(--color-bg)",
                        border: "1px solid var(--color-border)",
                        borderRadius: "8px",
                        fontSize: "12px",
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="searches" name="Поиски" stackId="a" fill="#6366f1" />
                    <Bar dataKey="injections" name="Инъекции" stackId="a" fill="#10b981" />
                    <Bar dataKey="writes" name="Записи" stackId="a" fill="#f59e0b" />
                    <Bar dataKey="mcp" name="MCP" stackId="a" fill="#a855f7" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
            {metrics.lastAt && (
              <p className="mt-2 text-xs text-text-muted">
                Последнее событие: {new Date(metrics.lastAt).toLocaleString()}
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-text-muted">Загрузка…</p>
        )}
      </Card>

      {error && (
        <div className="rounded-[10px] bg-red-500/10 border border-red-500/30 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {notice && (
        <div className="rounded-[10px] bg-green-500/10 border border-green-500/30 px-4 py-3 text-sm text-green-700 dark:text-green-400">
          {notice}
        </div>
      )}

      {project && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" icon="note_add" onClick={() => setAdding((v) => !v)}>
            Add memory
          </Button>
          <Button variant="secondary" size="sm" icon="data_object" onClick={toggleDigest}>
            {showDigest ? "Hide digest" : "Show agent digest"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={Boolean(rowBusy.scan)}
            onClick={rescan}
          >
            Rescan structure
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon="cleaning_services"
            loading={Boolean(rowBusy.cleanup)}
            onClick={() => setCleanupConfirm(true)}
          >
            Clean junk turns
          </Button>
        </div>
      )}

      {adding && project && (
        <Card title="Add memory">
          <div className="space-y-3">
            <Select
              label="Kind"
              value={addForm.kind}
              onChange={(e) => setAddForm((f) => ({ ...f, kind: e?.target?.value ?? e }))}
              options={addKindOptions}
            />
            <Input
              label="Title"
              value={addForm.title}
              onChange={(e) => setAddForm((f) => ({ ...f, title: e?.target?.value ?? e }))}
              placeholder="Short title"
            />
            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium text-text-main">Content (Markdown)</label>
              <textarea
                value={addForm.content}
                onChange={(e) => setAddForm((f) => ({ ...f, content: e?.target?.value ?? e }))}
                rows={5}
                className="w-full py-2.5 px-3 text-sm text-text-main bg-surface-2 rounded-[10px] border border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40 transition-all duration-150"
                placeholder="What should future sessions know?"
              />
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={submitAdd} loading={addBusy} disabled={!addForm.content.trim()}>
                Save
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            </div>
          </div>
        </Card>
      )}

      {showDigest && digest != null && (
        <Card title="Digest injected into agent prompts" subtitle={project}>
          <pre className="text-xs whitespace-pre-wrap text-text-main bg-surface-2 rounded-[10px] p-4 max-h-96 overflow-auto">
            {digest || "(empty — no memory for this project yet)"}
          </pre>
        </Card>
      )}

      {!project ? (
        <Card>
          <p className="text-sm text-text-muted">
            Pick a project above, or choose “Custom path…” to browse any project root.
          </p>
        </Card>
      ) : loading ? (
        <div className="p-6 text-sm text-text-muted">Loading…</div>
      ) : rows.length === 0 ? (
        <Card>
          <p className="text-sm text-text-muted">
            No memory rows{debouncedQuery ? ` matching “${debouncedQuery}”` : ""} for this project yet.
            Agents write turns automatically; facts and decisions appear after the first sessions
            or via the memory MCP / this form.
          </p>
        </Card>
      ) : (
        <div className="space-y-3">
          {rows.map((row) => {
            const busy = Boolean(rowBusy[row.id]);
            const decisionStatus = row.kind === "decision" ? row.meta?.decisionStatus : null;
            const isOpen = expanded === row.id;
            return (
              <Card key={row.id} padding="sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={KIND_VARIANTS[row.kind] || "default"} size="sm">
                        {row.kind}
                      </Badge>
                      <Badge variant="default" size="sm">
                        {row.scope}
                      </Badge>
                      {row.source && (
                        <Badge variant="default" size="sm">
                          {row.source}
                        </Badge>
                      )}
                      {Number(row.revision) > 0 && (
                        <Badge variant="info" size="sm">
                          rev {row.revision}
                        </Badge>
                      )}
                      {decisionStatus && (
                        <Badge variant={DECISION_VARIANTS[decisionStatus] || "default"} size="sm">
                          {decisionStatus}
                        </Badge>
                      )}
                      {row.status && row.status !== "active" && (
                        <Badge variant="warning" size="sm">
                          {row.status}
                        </Badge>
                      )}
                      {row.kind === "decision" && row.meta?.chosen && (
                        <span className="text-xs text-text-muted truncate">
                          → {row.meta.chosen}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : row.id)}
                      className="mt-1.5 text-left text-sm font-medium text-text-main hover:text-brand-500 transition-colors"
                    >
                      {rowTitle(row)}
                    </button>
                    <div className="mt-0.5 text-xs text-text-muted">
                      {formatTime(row.updatedAt)}
                      {row.meta?.scannedAt ? ` · scanned ${formatTime(row.meta.scannedAt)}` : ""}
                      {row.zedSessionId ? ` · session ${String(row.zedSessionId).slice(0, 8)}` : ""}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {row.status === "active" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => patchStatus(row, "archived")}
                      >
                        Archive
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => patchStatus(row, "active")}
                      >
                        Restore
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setDeleteTarget(row)}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
                {isOpen && (
                  <pre className="mt-3 text-xs whitespace-pre-wrap text-text-main bg-surface-2 rounded-[10px] p-4 max-h-96 overflow-auto">
                    {row.content}
                  </pre>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={removeRow}
        title="Delete memory"
        message={`Delete “${deleteTarget ? rowTitle(deleteTarget) : ""}”? This cannot be undone.`}
        confirmText="Delete"
      />

      <ConfirmModal
        isOpen={cleanupConfirm}
        onClose={() => setCleanupConfirm(false)}
        onConfirm={cleanupJunk}
        title="Clean junk turns"
        message="Delete auto-harvested turns whose prompt is only filler (давай, продолжай, кидай коммит…)? Project facts, decisions and meaningful turns stay."
        confirmText="Clean"
      />
    </div>
  );
}
