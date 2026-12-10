"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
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
    text: "Белый список команд, которые агенты могут запускать на хосте (тесты, php, docker). Правится только подписанными изменениями.",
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
    })();
    return () => {
      cancelled = true;
      clearInterval(pollRef.current);
    };
  }, [fetchStatus]);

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
    action === "daemon_restart" || action === "daemon_stop" || action === "vpn_switch";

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

  const refreshProbes = useCallback(async () => {
    setBusy(true);
    // Parallel probes share the single `job` panel — the last writer wins
    // there, but each payload also lands in its own card via handleJobDone.
    await Promise.all([
      runAction("preflight", { wait: true }),
      runAction("vpn_status", { wait: true }),
      runAction("daemon_status", { wait: true }),
    ]);
    setBusy(false);
  }, [runAction]);

  const daemon = status?.daemon;
  const queue = status?.queue;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-text-main">Начало работы</h1>
          <p className="text-sm text-text-muted mt-1">
            Онбординг: состояние host-runner, preflight хоста, VPN-канал и карта настроек.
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

      {/* Host-runner daemon */}
      <Card title="Host-runner демон" subtitle="systemd --user сервис на хосте">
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
              <div className="text-sm font-semibold text-text-main">{s.title}</div>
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
