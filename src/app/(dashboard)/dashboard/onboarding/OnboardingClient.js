"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import { Badge, Button, Card, Input, Modal } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";

/**
 * Onboarding / "что где настраивать" page.
 *
 * Everything host-side goes through POST /api/host-runner/control, which maps
 * a fixed action to a whitelisted daemon tool — this page never sends a tool
 * name or argv. Mutating actions ask for the dashboard password, the same
 * gate the whitelist editor uses. Jobs are asynchronous: the API returns a
 * jobId and we poll /api/host-runner/jobs until the daemon publishes a
 * terminal result into the read-only `out` mount.
 */

const TERMINAL = new Set([
  "ok",
  "failed",
  "timeout",
  "cancelled",
  "rejected",
  "spawn_failed",
]);

const SECTIONS = [
  {
    href: "/dashboard/providers",
    title: "Провайдеры API",
    text: "API-ключи и OAuth для OpenAI/Anthropic/Google-совместимых апстримов. ACP-агенты настраиваются отдельно.",
  },
  {
    href: "/dashboard/mcp-servers",
    title: "MCP-серверы",
    text: "Внешние MCP, проксируемые через /api/mcp-proxy — креды остаются на сервере, агент видит только endpoint.",
  },
  {
    href: "/dashboard/host-runner",
    title: "Host Runner",
    containerOnly: true,
    text: "Белый список команд, которые агенты могут запускать на хосте (тесты, php, docker). Актуально только при запуске в контейнере с host-runner демоном. Правится только подписанными изменениями.",
  },
  {
    href: "/dashboard/acp-permissions",
    title: "ACP-конфигурация",
    text: "Политика разрешений для CLI-агентов: что можно читать/править/выполнять внутри и вне рабочей директории.",
  },
  {
    href: "/dashboard/skills",
    title: "Скиллы",
    text: "Промпт-наборы, которые подмешиваются в сессии агентов.",
  },
  {
    href: "/dashboard/usage",
    title: "Usage и логи",
    text: "Учёт токенов и Request Logger — сюда смотреть, что реально ушло в модель.",
  },
];

function fmtUptime(sec) {
  if (!Number.isFinite(sec)) return "—";
  const s = Math.floor(sec);
  if (s < 60) return `${s}с`;
  if (s < 3600) return `${Math.floor(s / 60)}м`;
  return `${Math.floor(s / 3600)}ч ${Math.floor((s % 3600) / 60)}м`;
}

function jobIsLive(job) {
  return job && !TERMINAL.has(job.status) && job.status !== "unknown";
}

/**
 * Collapsible "what is this and why" note for an onboarding section.
 * The page is a map of host-side switches; each section needs its purpose
 * one click away without turning the page into a wall of text.
 */
function HelpNote({ children }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-text-muted hover:text-text-main transition-colors"
      >
        <span className="material-symbols-outlined text-[14px]">help</span>
        {open ? "Скрыть справку" : "Что это и зачем?"}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1 rounded-lg border border-border-subtle bg-surface-2/60 px-3 py-2 text-text-muted">
          {children}
        </div>
      )}
    </div>
  );
}

HelpNote.propTypes = {
  children: PropTypes.node,
};

export default function OnboardingClient() {
  const notify = useNotificationStore();
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [job, setJob] = useState(null);
  const [busy, setBusy] = useState(false);
  const [passwordAction, setPasswordAction] = useState(null);
  const [password, setPassword] = useState("");
  const [preflight, setPreflight] = useState(null);
  const [vpn, setVpn] = useState(null);
  const [daemonCtl, setDaemonCtl] = useState(null);
  const [headroom, setHeadroom] = useState(null);
  const [acpAgents, setAcpAgents] = useState(null);
  const [acpBusy, setAcpBusy] = useState(null);
  const [dockerContainer, setDockerContainer] = useState("acp-agenter-acp-ui");
  const [dockerService, setDockerService] = useState("acp-agenter-acp-ui");
  const pollRef = useRef(null);

  const fetchStatus = useCallback(async () => {
    const res = await fetch("/api/host-runner/status", { cache: "no-store" });
    return res.json();
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await fetchStatus());
      setStatusError(null);
    } catch (error) {
      setStatusError(String(error));
    }
  }, [fetchStatus]);

  const loadHeadroom = useCallback(async () => {
    try {
      const res = await fetch("/api/headroom/status", { cache: "no-store" });
      setHeadroom(await res.json());
    } catch (error) {
      setHeadroom({ error: String(error) });
    }
  }, []);

  // The agent card already owns model/proxy editing; here we only report state
  // and offer the catalog sync / adapter install shortcuts.
  const loadAcpAgents = useCallback(async ({ probe = false } = {}) => {
    try {
      const res = await fetch(`/api/acp-status${probe ? "?probe=1" : ""}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const list = Array.isArray(data.providers) ? data.providers : [];
      const settings = await Promise.all(list.map(async (p) => {
        try {
          const r = await fetch(`/api/acp-agents/${encodeURIComponent(p.providerId)}`, { cache: "no-store" });
          return r.ok ? await r.json() : {};
        } catch {
          return {};
        }
      }));
      setAcpAgents(list.map((p, i) => ({
        ...p,
        enabled: settings[i]?.enabled,
        enabledModels: settings[i]?.enabledModels,
        proxyUrl: settings[i]?.proxyUrl,
      })));
    } catch (error) {
      setAcpAgents({ error: String(error) });
    }
  }, []);

  const extractProbe = useCallback((result) => {
    const text = result?.stdoutTail || "";
    try {
      return JSON.parse(text.slice(text.indexOf("{")));
    } catch {
      return text ? { raw: text } : null;
    }
  }, []);

  // Route a finished job's payload into the panel it belongs to. Probes can
  // finish either synchronously (wait: true) or later via polling.
  const handleJobDone = useCallback((data) => {
    if (data.status !== "ok") return;
    const probe = extractProbe(data);
    if (!probe) return;
    const tool = data.tool;
    const argv = Array.isArray(data.argv) ? data.argv : [];
    if (tool === "host_preflight") setPreflight(probe);
    else if (tool === "vpn_switch" && argv.includes("status")) setVpn(probe);
    else if (tool === "daemon_ctl" && argv.includes("status")) setDaemonCtl(probe);
  }, [extractProbe]);

  const pollJob = useCallback(async (id) => {
    try {
      const res = await fetch(`/api/host-runner/jobs?id=${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      const data = await res.json();
      setJob(data);
      if (TERMINAL.has(data.status) || data.status === "unknown") {
        clearInterval(pollRef.current);
        pollRef.current = null;
        setBusy(false);
        handleJobDone(data);
        if (data.status === "ok") notify.success("Операция завершена");
        else if (data.status !== "unknown")
          notify.error(`Задача завершилась со статусом ${data.status}`);
        loadStatus();
      }
    } catch {
      /* transient poll failure — keep polling */
    }
  }, [handleJobDone, loadStatus, notify]);

  const startPolling = useCallback((id) => {
    clearInterval(pollRef.current);
    pollRef.current = setInterval(() => pollJob(id), 2000);
    pollJob(id);
  }, [pollJob]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await fetchStatus();
        if (cancelled) return;
        setStatus(data);
        setStatusError(null);
      } catch (error) {
        if (!cancelled) setStatusError(String(error));
      }
      if (cancelled) return;
      await Promise.all([loadHeadroom(), loadAcpAgents()]);
    })();
    return () => {
      cancelled = true;
      clearInterval(pollRef.current);
    };
  }, [fetchStatus, loadAcpAgents, loadHeadroom]);

  const runAction = useCallback(async (action, { channel, password: pw, wait = false } = {}) => {
    setBusy(true);
    try {
      const res = await fetch("/api/host-runner/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, channel, password: pw, wait }),
      });
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.error || `HTTP ${res.status}`, "Host runner");
        setBusy(false);
        return null;
      }
      const result = data.job;
      setJob(result);
      if (jobIsLive(result)) {
        startPolling(result.id);
      } else {
        setBusy(false);
        handleJobDone(result);
        if (result.status === "ok") notify.success("Операция завершена");
        loadStatus();
      }
      return result;
    } catch (error) {
      notify.error(String(error), "Host runner");
      setBusy(false);
      return null;
    }
  }, [handleJobDone, loadStatus, notify, startPolling]);

  const needsPassword = (action) =>
    action === "daemon_restart" ||
    action === "daemon_stop" ||
    action === "docker_compose_restart" ||
    action === "vpn_switch";

  const requestAction = useCallback((action, opts = {}) => {
    if (needsPassword(action)) {
      setPassword("");
      setPasswordAction({ action, ...opts });
      return;
    }
    runAction(action, opts);
  }, [runAction]);

  const submitPassword = useCallback(() => {
    if (!passwordAction) return;
    const { action, ...opts } = passwordAction;
    setPasswordAction(null);
    runAction(action, { ...opts, password });
  }, [passwordAction, password, runAction]);

  const headroomAction = useCallback(async (action) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/headroom/${action}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) notify.error(data.error || `HTTP ${res.status}`, "Headroom");
      else notify.success(action === "start" ? "Headroom запущен" : "Headroom остановлен");
      await loadHeadroom();
    } catch (error) {
      notify.error(String(error), "Headroom");
    } finally {
      setBusy(false);
    }
  }, [loadHeadroom, notify]);

  const acpAction = useCallback(async (providerId, kind) => {
    setAcpBusy(providerId);
    try {
      let res;
      if (kind === "install") {
        res = await fetch("/api/acp-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: providerId }),
        });
      } else {
        res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}/catalog?sync=1`, {
          cache: "no-store",
        });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) notify.error(data.error || `HTTP ${res.status}`, providerId);
      else if (kind === "install") notify.success(`Адаптер ${providerId} установлен`);
      else notify.success(`Каталог ${providerId}: ${data.models?.length ?? 0} моделей`);
      await loadAcpAgents();
    } catch (error) {
      notify.error(String(error), providerId);
    } finally {
      setAcpBusy(null);
    }
  }, [loadAcpAgents, notify]);

  const refreshProbes = useCallback(async () => {
    setBusy(true);
    // Parallel probes share the single `job` panel — the last writer wins
    // there, but each payload also lands in its own card via handleJobDone.
    await Promise.all([
      runAction("preflight", { wait: true }),
      runAction("vpn_status", { wait: true }),
      runAction("daemon_status", { wait: true }),
      loadHeadroom(),
      loadAcpAgents(),
    ]);
    setBusy(false);
  }, [loadAcpAgents, loadHeadroom, runAction]);

  const daemon = status?.daemon;
  const queue = status?.queue;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-text-main">Начало работы</h1>
          <p className="text-sm text-text-muted mt-1">
            Базовая настройка AcpAgenter — актуальна при любом способе запуска (контейнер,
            bare metal, VM): провайдеры, MCP, ACP-агенты, Headroom, скиллы. Ниже отдельным
            блоком — разделы, которые нужны только при запуске в Docker-контейнере с
            host-runner демоном на хосте; при запуске без контейнера они не применимы.
            У каждого раздела есть справка «Что это и зачем?».
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={refreshProbes} disabled={busy}>
            Обновить всё
          </Button>
          <Button variant="ghost" size="sm" onClick={loadStatus} disabled={busy}>
            Статус
          </Button>
        </div>
      </div>

      {statusError && (
        <Card className="p-4 border border-red-500/40 text-sm text-red-400">
          Не удалось прочитать статус: {statusError}
        </Card>
      )}

      {/* ── Any deployment ── */}
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wide text-text-muted">
          Основная настройка — любой запуск
        </h2>
        <p className="text-xs text-text-muted mt-1 mb-3">
          Актуально независимо от того, где крутится AcpAgenter: Docker-контейнер, bare metal
          или VM. Агентам не нужны ни демон, ни VPN, ни docker-доступ.
        </p>
      </div>

      {/* Headroom */}
      <Card
        title="Headroom (token saver)"
        subtitle="сжатие контекста для REST-пути; полные настройки — на странице Token Saver"
        action={
          <Button size="sm" variant="ghost" onClick={loadHeadroom} disabled={busy}>
            Обновить
          </Button>
        }
      >
        <HelpNote>
          <p>
            Headroom — локальный прокси, который сжимает контекст запросов к REST-моделям
            (ACP-агенты идут мимо него), экономя токены.
          </p>
          <p>
            Здесь видны статус «запущен/установлен», версия, URL и extras (
            <code className="font-mono">code</code>, <code className="font-mono">ml</code>). «Старт»/«Стоп»
            управляют локальным процессом; тонкие настройки (уровень сжатия, автостарт) — на странице Token Saver.
          </p>
        </HelpNote>
        {!headroom ? (
          <p className="text-sm text-text-muted">Загрузка…</p>
        ) : headroom.error ? (
          <p className="text-sm text-red-400">{headroom.error}</p>
        ) : (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={headroom.running ? "success" : "warning"}>
                {headroom.running ? "запущен" : "остановлен"}
              </Badge>
              <Badge variant={headroom.installed ? "success" : "error"}>
                {headroom.installed ? "установлен" : "не установлен"}
              </Badge>
              {headroom.version && <span className="text-text-muted">v{headroom.version}</span>}
              {headroom.url && <span className="font-mono text-xs text-text-muted">{headroom.url}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
              <span>extras:</span>
              <Badge variant={headroom.extras?.code ? "success" : "warning"}>code</Badge>
              <Badge variant={headroom.extras?.ml ? "success" : "warning"}>ml</Badge>
              {!headroom.localUrl && <span>внешний URL — локальный старт недоступен</span>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => headroomAction("start")} disabled={busy || !headroom.canStart}>
                Старт
              </Button>
              <Button size="sm" variant="secondary" onClick={() => headroomAction("stop")} disabled={busy || !headroom.running}>
                Стоп
              </Button>
              <Link href="/dashboard/token-saver">
                <Button size="sm" variant="ghost">Настройки →</Button>
              </Link>
            </div>
          </div>
        )}
      </Card>

      {/* ACP agents */}
      <Card
        title="ACP-агенты"
        subtitle="каталог агента, публикуемые модели и per-agent proxy — редактируются на карточке провайдера"
        action={
          <Button size="sm" variant="ghost" onClick={() => loadAcpAgents({ probe: true })} disabled={busy || acpBusy}>
            Проверить всех
          </Button>
        }
      >
        <HelpNote>
          <p>
            ACP-агенты (Codex, OpenCode, Koda, Cursor, …) запускаются как локальные процессы
            и общаются по протоколу ACP; это не API-провайдеры.
          </p>
          <p>
            Строка показывает, установлен ли бинарь, включён ли агент, сколько моделей опубликовано
            и какой у него proxy. «Адаптер» ставит недостающий bridge-пакет, «Каталог» перечитывает
            модели из самого агента, «Настроить» открывает карточку провайдера со всеми правками.
          </p>
        </HelpNote>
        {!Array.isArray(acpAgents) ? (
          <p className="text-sm text-text-muted">{acpAgents?.error || "Загрузка…"}</p>
        ) : acpAgents.length === 0 ? (
          <p className="text-sm text-text-muted">ACP-агенты не зарегистрированы.</p>
        ) : (
          <div className="space-y-2">
            {acpAgents.map((agent) => (
              <div key={agent.providerId} className="flex flex-wrap items-center gap-2 p-2 rounded-[10px] border border-border-subtle">
                <Badge
                  variant={
                    agent.status === "working"
                      ? "success"
                      : agent.status === "missing"
                        ? "warning"
                        : "error"
                  }
                >
                  {agent.status}
                </Badge>
                <span className="font-mono text-sm">{agent.providerId}</span>
                {agent.enabled === false && <Badge variant="warning">выключен</Badge>}
                {Array.isArray(agent.enabledModels) && (
                  <span className="text-xs text-text-muted">моделей: {agent.enabledModels.length}</span>
                )}
                {agent.proxyUrl && <span className="text-xs text-text-muted truncate max-w-[240px]">proxy: {agent.proxyUrl}</span>}
                <div className="flex gap-1 ml-auto">
                  {agent.setup?.needed && (
                    <Button size="sm" variant="secondary" onClick={() => acpAction(agent.providerId, "install")} disabled={busy || acpBusy === agent.providerId}>
                      Адаптер
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => acpAction(agent.providerId, "sync")} disabled={busy || acpBusy === agent.providerId}>
                    Каталог
                  </Button>
                  <Link href={`/dashboard/providers/${encodeURIComponent(agent.providerId)}`}>
                    <Button size="sm" variant="ghost">Настроить →</Button>
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* ── Container deployment only ── */}
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wide text-text-muted">
          Запуск в контейнере — только для Docker-деплоя
        </h2>
        <p className="text-xs text-text-muted mt-1 mb-3">
          Эти разделы работают через host-runner: мост между контейнером и хостом, где живут
          systemd-демон, VPN-контейнеры, docker и файлы проекта. При запуске AcpAgenter
          напрямую на хосте или VM весь этот блок можно игнорировать — роутер и ACP-агенты
          работают без него.
        </p>
      </div>

      {/* Host-runner daemon */}
      <Card title="Host-runner демон" subtitle="systemd --user сервис на хосте">
        <HelpNote>
          <p>
            Мост между контейнером и хостом: агенты кладут задания в очередь, демон на хосте
            выполняет только команды из whitelist и возвращает результат.
          </p>
          <p>
            У контейнера нет прямого доступа к Docker и файлам хоста, поэтому без демона
            host-команды (<code className="font-mono">docker_*</code>, <code className="font-mono">godot_*</code>, e2e, php-тесты) не работают.
          </p>
          <p>
            «Перезапустить»/«Остановить» управляют systemd-сервисом и требуют пароль дашборда;
            «Whitelist» открывает список разрешённых команд. «Правки подписаны» означает, что
            на хосте есть ключ и whitelist можно менять из интерфейса.
          </p>
        </HelpNote>
        {!status ? (
          <p className="text-sm text-text-muted">Загрузка…</p>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <Badge
                variant={
                  daemon?.running
                    ? "success"
                    : daemon?.stale
                      ? "warning"
                      : status?.snapshot
                        ? "warning"
                        : "error"
                }
              >
                {daemon?.running
                  ? "работает"
                  : daemon?.stale
                    ? "heartbeat протух"
                    : status?.snapshot
                      ? "старый демон? (нет heartbeat)"
                      : "не запущен"}
              </Badge>
              {daemon?.pid && <span className="text-text-muted">pid {daemon.pid}</span>}
              {daemon?.uptimeSec != null && (
                <span className="text-text-muted">uptime {fmtUptime(daemon.uptimeSec)}</span>
              )}
              <span className="text-text-muted">
                инструментов: {status.tools?.length ?? 0}
              </span>
              <Badge variant={status.authConfigured ? "success" : "warning"}>
                {status.authConfigured ? "правки подписаны" : "нет ключа — правки выключены"}
              </Badge>
            </div>
            {queue && (
              <p className="text-xs text-text-muted">
                очередь: {queue.inDir} → {queue.outDir}
                {!queue.inMounted || !queue.outMounted ? " (НЕ смонтирована!)" : ""}
              </p>
            )}
            {daemonCtl?.raw && (
              <pre className="text-xs bg-surface-2 rounded p-2 overflow-auto max-h-32">{daemonCtl.raw}</pre>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => requestAction("daemon_status", { wait: true })} disabled={busy}>
                systemctl status
              </Button>
              <Button size="sm" variant="secondary" onClick={() => requestAction("daemon_restart")} disabled={busy || !daemon?.running}>
                Перезапустить
              </Button>
              <Button size="sm" variant="danger" onClick={() => requestAction("daemon_stop")} disabled={busy || !daemon?.running}>
                Остановить
              </Button>
              <Link href="/dashboard/host-runner">
                <Button size="sm" variant="ghost">Whitelist →</Button>
              </Link>
            </div>
            {!daemon?.running && status && (
              <p className="text-xs text-yellow-500/90">
                {status.snapshot
                  ? "Heartbeat отсутствует — либо демон старой сборки, либо мёртв. Если действия висят в queued, перезапусти на хосте: systemctl --user restart aag-host-runner"
                  : "Демон не отвечает — действия через очередь не выполнятся. Запусти на хосте: systemctl --user restart aag-host-runner"}
              </p>
            )}
          </div>
        )}
      </Card>

      {/* Preflight */}
      <Card
        title="Preflight хоста"
        subtitle="node / python3 / docker / compose / systemd --user — read-only проверка"
        action={
          <Button size="sm" variant="secondary" onClick={() => requestAction("preflight", { wait: true })} disabled={busy}>
            Проверить
          </Button>
        }
      >
        <HelpNote>
          <p>
            Read-only проверка того, что на хосте установлено и доступно: node, python3,
            docker, compose и systemd --user.
          </p>
          <p>
            Если пункт показывает «нет», соответствующие hostrunner-команды (docker-инструменты,
            e2e, php-тесты, управление демоном) не смогут запуститься, пока не установишь это на хосте.
          </p>
        </HelpNote>
        {!preflight ? (
          <p className="text-sm text-text-muted">Ещё не запускалось.</p>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {Object.entries(preflight.checks || {}).map(([name, check]) => (
              <div key={name} className="flex items-center gap-2 text-sm">
                <Badge variant={check.ok ? "success" : "error"}>{check.ok ? "ok" : "нет"}</Badge>
                <span className="font-mono">{name}</span>
                {check.version && <span className="text-text-muted text-xs truncate">{check.version}</span>}
              </div>
            ))}
            {preflight.systemdUser && (
              <div className="flex items-center gap-2 text-sm col-span-full">
                <Badge variant={preflight.systemdUser.ok ? "success" : "warning"}>
                  systemd --user
                </Badge>
                <span className="text-text-muted text-xs">
                  {preflight.systemdUser.unit}: {preflight.systemdUser.state}
                </span>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* VPN */}
      <Card
        title="VPN-канал"
        subtitle="gluetun (OpenVPN) или singbox (Hiddify) — переключение пересоздаёт контейнеры, возможен даунтайм"
        action={
          <Button size="sm" variant="ghost" onClick={() => requestAction("vpn_status", { wait: true })} disabled={busy}>
            Обновить
          </Button>
        }
      >
        <HelpNote>
          <p>
            VPN-канал определяет сетевой namespace контейнера: <code className="font-mono">gluetun</code>{" "}
            (OpenVPN) или <code className="font-mono">singbox</code> (Hiddify). Весь исходящий трафик
            приложения идёт через выбранный туннель.
          </p>
          <p>
            Переключение пересоздаёт VPN-контейнеры и контейнер acp-agenter — текущий запрос оборвётся,
            поэтому кнопки требуют пароль. «Обновить» просто читает состояние туннеля.
          </p>
        </HelpNote>
        <div className="space-y-3">
          <div className="text-sm text-text-muted">
            {vpn?.raw ? (
              <pre className="text-xs bg-surface-2 rounded p-2 overflow-auto max-h-32">{vpn.raw}</pre>
            ) : (
              "Статус ещё не запрашивался — кнопка «Обновить» или «Обновить всё»."
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => requestAction("vpn_switch", { channel: "gluetun" })}
              disabled={busy}
            >
              Канал: gluetun
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => requestAction("vpn_switch", { channel: "singbox" })}
              disabled={busy}
            >
              Канал: singbox
            </Button>
          </div>
          <p className="text-xs text-yellow-500/90">
            Переключение канала пересоздаёт VPN-контейнеры и контейнер acp-agenter —
            запрос, который его инициировал, оборвётся. Задача на хосте доработает,
            результат смотри в панели задачи ниже.
          </p>
        </div>
      </Card>

      {/* Docker / host commands */}
      <Card
        title="Docker и хостовые команды"
        subtitle="только whitelisted docker_* инструменты host-runner; результат — в панели задачи ниже"
        action={
          <Button size="sm" variant="ghost" onClick={() => requestAction("docker_compose_ps")} disabled={busy}>
            Compose ps
          </Button>
        }
      >
        <HelpNote>
          <p>
            Узкий набор docker-команд через hostrunner: список контейнеров, статус compose-стека,
            логи контейнера и перезапуск сервиса. Произвольный exec недоступен осознанно.
          </p>
          <p>
            Перезапуск сервиса меняет состояние хоста, поэтому требует пароль дашборда.
            Результат любой команды появляется в панели «Задача» ниже.
          </p>
        </HelpNote>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => requestAction("docker_ps")} disabled={busy}>
              docker ps
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Input
              label="Контейнер"
              value={dockerContainer}
              onChange={(e) => setDockerContainer(e.target.value)}
              className="max-w-xs"
            />
            <Button size="sm" variant="secondary" onClick={() => requestAction("docker_logs", { container: dockerContainer })} disabled={busy || !dockerContainer.trim()}>
              Логи
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Input
              label="Сервис compose"
              value={dockerService}
              onChange={(e) => setDockerService(e.target.value)}
              className="max-w-xs"
            />
            <Button size="sm" variant="danger" onClick={() => requestAction("docker_compose_restart", { service: dockerService })} disabled={busy || !dockerService.trim()}>
              Перезапустить сервис
            </Button>
          </div>
          <p className="text-xs text-yellow-500/90">
            Перезапуск сервиса меняет состояние хоста — потребуется пароль дашборда.
          </p>
        </div>
      </Card>

      {/* Last job */}
      {job && (
        <Card title="Задача" subtitle={job.id}>
          <div className="space-y-2 text-sm">
            <div className="flex items-center gap-2">
              <Badge
                variant={
                  job.status === "ok"
                    ? "success"
                    : TERMINAL.has(job.status)
                      ? "error"
                      : "warning"
                }
              >
                {job.status}
              </Badge>
              {job.tool && <span className="text-text-muted font-mono text-xs">{job.tool}</span>}
              {job.durationMs != null && (
                <span className="text-text-muted text-xs">{Math.round(job.durationMs / 100) / 10}с</span>
              )}
            </div>
            {job.error && <p className="text-red-400 text-xs">{job.error}</p>}
            {job.stdoutTail && (
              <pre className="text-xs bg-surface-2 rounded p-2 overflow-auto max-h-48 whitespace-pre-wrap">{job.stdoutTail}</pre>
            )}
            {job.stderrTail && (
              <pre className="text-xs bg-surface-2 rounded p-2 overflow-auto max-h-48 whitespace-pre-wrap text-red-300/80">{job.stderrTail}</pre>
            )}
          </div>
        </Card>
      )}

      {/* Map of settings */}
      <Card title="Что где настраивать">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {SECTIONS.map((s) => (
            <Link
              key={s.href}
              href={s.href}
              className="block p-3 rounded-[10px] border border-border-subtle hover:border-brand-500/40 hover:bg-surface-2 transition-colors"
            >
              <div className="flex items-center gap-2">
                <div className="text-sm font-semibold text-text-main">{s.title}</div>
                {s.containerOnly && <Badge variant="warning">контейнер</Badge>}
              </div>
              <div className="text-xs text-text-muted mt-1">{s.text}</div>
            </Link>
          ))}
        </div>
      </Card>

      {/* Password modal */}
      <Modal
        isOpen={Boolean(passwordAction)}
        onClose={() => setPasswordAction(null)}
        title="Пароль дашборда"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setPasswordAction(null)}>
              Отмена
            </Button>
            <Button size="sm" onClick={submitPassword} disabled={!password}>
              Подтвердить
            </Button>
          </div>
        }
      >
        <p className="text-sm text-text-muted mb-3">
          Действие <code className="font-mono">{passwordAction?.action}</code> меняет состояние хоста —
          нужен пароль дашборда (тот же, что для правки whitelist).
        </p>
        <Input
          type="password"
          label="Пароль"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
      </Modal>
    </div>
  );
}
