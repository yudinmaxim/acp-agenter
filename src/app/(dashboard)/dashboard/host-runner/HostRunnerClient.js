"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, Input, Modal, Toggle } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";
import { parseCommandLine, formatArgv } from "@/lib/hostRunner/argv";

/**
 * Editor for the host-runner whitelist — the list of commands an in-container
 * agent is allowed to ask the host to execute through the `hostrunner_*` MCP
 * tools.
 *
 * The file being edited is not in this container. It lives on the host, out of
 * reach of agents, and every save travels as a message signed with a key
 * derived from the dashboard password — because agents share this container
 * with the API as the same uid, so nothing else separates them. That password
 * is the gate; everything on this page is validation and readability, and both
 * the server and the daemon re-check all of it independently.
 */

const EMPTY_CONFIG = {
  allowedRoots: ["/home/maxim/Projects"],
  godotBin: "",
  envAllowlist: ["PATH", "HOME", "LANG", "LC_ALL", "TZ"],
  maxConcurrent: 1,
  maxPending: 50,
  maxOutputBytes: 200000,
  maxTailBytes: 16000,
  defaultTimeoutMs: 900000,
  maxTimeoutMs: 3600000,
  pollMs: 250,
  auditFile: "",
  tools: {},
};

const NUMERIC_FIELDS = [
  {
    key: "maxConcurrent",
    label: "Параллельно",
    hint: "Сколько задач выполняется одновременно.",
  },
  {
    key: "maxPending",
    label: "В очереди",
    hint: "Глубина очереди, после которой новые задачи ждут в `in/`.",
  },
  {
    key: "maxOutputBytes",
    label: "Макс. лог (байт)",
    hint: "Жёсткий лимит захваченного вывода одной задачи.",
  },
  {
    key: "defaultTimeoutMs",
    label: "Таймаут по умолчанию (мс)",
    hint: "Используется, если ни инструмент, ни запрос не задали свой.",
  },
  {
    key: "maxTimeoutMs",
    label: "Макс. таймаут (мс)",
    hint: "Верхняя граница, которую может запросить заявка.",
  },
  {
    key: "pollMs",
    label: "Интервал опроса (мс)",
    hint: "Как часто демон ищет новые задачи.",
  },
];

const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const lines = (text) =>
  String(text ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

const envToText = (env) =>
  Object.entries(env || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

const textToEnv = (text) => {
  const env = {};
  for (const line of lines(text)) {
    const idx = line.indexOf("=");
    if (idx <= 0) throw new Error(`env line "${line}" must be KEY=value`);
    env[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return env;
};

export default function HostRunnerClient() {
  const notify = useNotificationStore();
  const [config, setConfig] = useState(null);
  const [configPath, setConfigPath] = useState("");
  const [writable, setWritable] = useState(false);
  const [authConfigured, setAuthConfigured] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [dirty, setDirty] = useState(false);
  // The dashboard password is asked in a modal exactly when an action needs a
  // signature — never stored, never shown on the page between actions.
  const [passwordPrompt, setPasswordPrompt] = useState(null);
  // Rejected agent calls waiting for an explicit operator decision.
  const [pending, setPending] = useState([]);
  const [approvalArgv, setApprovalArgv] = useState({});
  const [approving, setApproving] = useState("");
  const [search, setSearch] = useState("");

  // Command lines are kept as free text while editing: re-parsing argv on every
  // keystroke would fight the user (an unbalanced quote would wipe the field).
  const [cmdLines, setCmdLines] = useState({});
  const [envText, setEnvText] = useState({});
  const [cwdText, setCwdText] = useState({});
  const [newToolName, setNewToolName] = useState("");

  // One load implementation, driven by `refreshKey`: the effect does the fetch
  // itself (react-hooks/set-state-in-effect rejects calling a setState-heavy
  // helper from an effect body), and «Обновить» just bumps the key from an event
  // handler, where setting `loading` is fine.
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/host-runner/config", {
          cache: "no-store",
        });
        const data = await res.json();
        if (cancelled) return;
        setConfigPath(data.configPath || "");
        setWritable(Boolean(data.writable));
        setAuthConfigured(Boolean(data.authConfigured));
        if (!data.config) {
          setLoadError(
            data.error ||
              "Whitelist не найден. Демон не стартует без него — добавьте команду ниже, чтобы его создать.",
          );
          setConfig({ ...EMPTY_CONFIG, tools: {} });
          setCmdLines({});
          setEnvText({});
          setCwdText({});
          return;
        }
        setConfig(data.config);
        setCmdLines(
          Object.fromEntries(
            Object.entries(data.config.tools).map(([name, tool]) => [
              name,
              formatArgv(tool.argv),
            ]),
          ),
        );
        setEnvText(
          Object.fromEntries(
            Object.entries(data.config.tools).map(([name, tool]) => [
              name,
              envToText(tool.env),
            ]),
          ),
        );
        setCwdText(
          Object.fromEntries(
            Object.entries(data.config.tools).map(([name, tool]) => [
              name,
              (tool.allowedCwd || []).join("\n"),
            ]),
          ),
        );
        // Approval requests live in the daemon's read-only out mount.
        try {
          const pr = await fetch("/api/host-runner/pending", { cache: "no-store" });
          if (pr.ok && !cancelled) {
            const pd = await pr.json();
            const approvedMap = data.config.approvedRequests || {};
            const list = Array.isArray(pd.requests) ? pd.requests : [];
            // One card per tool name: prefer the approved one, then newest.
            // After a name is approved the repeated probes go to the trash.
            const byTool = new Map();
            for (const r of list) {
              const rank = approvedMap[r.fingerprint] ? 1 : 0;
              const prev = byTool.get(r.tool);
              const prevRank = prev ? (approvedMap[prev.fingerprint] ? 1 : 0) : -1;
              if (rank > prevRank || (rank === prevRank && String(r.createdAt || "") > String(prev?.createdAt || ""))) {
                byTool.set(r.tool, r);
              }
            }
            const visible = [...byTool.values()];
            setPending(visible);
            setApprovalArgv(
              Object.fromEntries(
                visible.map((r) => {
                  // Once approved, show the exact saved argv — it survives F5.
                  const saved = approvedMap[r.fingerprint]?.argv;
                  if (Array.isArray(saved)) return [r.fingerprint, formatArgv(saved)];
                  // A starting guess only: the operator must still check it.
                  const base = String(r.tool || "")
                    .split("_")
                    .map((part) => part.trim())
                    .filter(Boolean);
                  const args = Array.isArray(r.args) ? r.args : [];
                  return [r.fingerprint, formatArgv([...base, ...args])];
                }),
              ),
            );
          }
        } catch {
          /* no approval queue available — keep the page usable */
        }
        setLoadError("");
      } catch {
        if (!cancelled) setLoadError("Не удалось загрузить whitelist");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const patch = useCallback((updater) => {
    setDirty(true);
    setFormError("");
    setConfig((prev) => (prev ? updater(prev) : prev));
  }, []);

  const patchTool = useCallback(
    (name, changes) => {
      patch((prev) => ({
        ...prev,
        tools: { ...prev.tools, [name]: { ...prev.tools[name], ...changes } },
      }));
    },
    [patch],
  );

  const addTool = () => {
    const name = newToolName.trim();
    if (!TOOL_NAME_RE.test(name)) {
      setFormError(
        `Имя инструмента должно соответствовать ${TOOL_NAME_RE.source}`,
      );
      return;
    }
    if (config.tools[name]) {
      setFormError(`Инструмент «${name}» уже существует`);
      return;
    }
    patch((prev) => ({
      ...prev,
      tools: {
        ...prev.tools,
        [name]: { description: "", argv: [], timeoutMs: 600000, enabled: true },
      },
    }));
    setCmdLines((prev) => ({ ...prev, [name]: "" }));
    setEnvText((prev) => ({ ...prev, [name]: "" }));
    setCwdText((prev) => ({ ...prev, [name]: "" }));
    setNewToolName("");
  };

  const removeTool = (name) => {
    patch((prev) => {
      const tools = { ...prev.tools };
      delete tools[name];
      return { ...prev, tools };
    });
  };

  const argvError = useMemo(() => {
    const errs = {};
    for (const [name, text] of Object.entries(cmdLines)) {
      if (!config?.tools?.[name]) continue;
      try {
        parseCommandLine(text);
      } catch (error) {
        errs[name] = error.message;
      }
    }
    return errs;
  }, [cmdLines, config]);

  const withPassword = useCallback((kind, action) => {
    setFormError("");
    setPasswordPrompt({ kind, action });
  }, []);

  const save = async (password) => {
    if (!config) return;
    setSaving(true);
    setFormError("");
    try {
      const tools = {};
      for (const [name, tool] of Object.entries(config.tools)) {
        const argv = parseCommandLine(cmdLines[name] ?? "");
        if (!argv.length) throw new Error(`«${name}» нужна команда`);
        tools[name] = {
          ...tool,
          argv,
          env: textToEnv(envText[name] ?? ""),
          allowedCwd: lines(cwdText[name] ?? ""),
        };
      }
      if (!Object.keys(tools).length)
        throw new Error("Добавьте хотя бы одну команду");
      if (!lines(config.allowedRoots || []).length) {
        throw new Error(
          "allowedRoots должен содержать хотя бы один абсолютный путь",
        );
      }

      const res = await fetch("/api/host-runner/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: { ...config, tools }, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Не удалось сохранить");

      setConfig(data.config);
      setConfigPath(data.configPath || configPath);
      setWritable(Boolean(data.writable));
      setAuthConfigured(Boolean(data.authConfigured));
      setDirty(false);
      notify.success("Whitelist сохранён — хостовый демон применил изменения");
    } catch (error) {
      setFormError(error.message);
    } finally {
      setSaving(false);
    }
  };

  // Approve one exact request (tool + args + cwd). The daemon keys approvals by
  // a fingerprint of those fields, so no wildcard is ever granted.
  const approve = async (req, password) => {
    if (!config) return;
    const argv = parseCommandLine(approvalArgv[req.fingerprint] ?? "");
    if (!argv.length) {
      setFormError("Укажите команду, которую разрешить агенту.");
      return;
    }
    setApproving(req.fingerprint);
    setFormError("");
    try {
      const approvedRequests = {
        ...(config.approvedRequests || {}),
        [req.fingerprint]: {
          tool: req.tool,
          args: Array.isArray(req.args) ? req.args : [],
          cwd: req.cwd,
          argv,
          approvedAt: new Date().toISOString(),
        },
      };
      const res = await fetch("/api/host-runner/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: { ...config, approvedRequests },
          password,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Не удалось одобрить запрос");
      setConfig(data.config);
      notify.success("Запрос одобрен — агент может повторить вызов");
      setRefreshKey((k) => k + 1);
    } catch (error) {
      setFormError(error.message);
    } finally {
      setApproving("");
    }
  };

  // Re-save an existing approval with the edited argv (same exact fingerprint).
  const saveApproval = async (req, password) => approve(req, password);

  // Remove an approval: the exact call is rejected again and the request
  // returns to the pending list.
  const revokeApproval = async (req, password) => {
    if (!config) return;
    setApproving(req.fingerprint);
    setFormError("");
    try {
      const approvedRequests = { ...(config.approvedRequests || {}) };
      delete approvedRequests[req.fingerprint];
      const res = await fetch("/api/host-runner/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: { ...config, approvedRequests }, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Не удалось отозвать одобрение");
      setConfig(data.config);
      setConfigPath(data.configPath || configPath);
      setWritable(Boolean(data.writable));
      setAuthConfigured(Boolean(data.authConfigured));
      notify.success("Одобрение отозвано");
      setRefreshKey((k) => k + 1);
    } catch (error) {
      setFormError(error.message);
    } finally {
      setApproving("");
    }
  };

  // Copy an approved exact command into the editable whitelist. The approval
  // itself stays: a retry of the same fingerprint must keep working, while the
  // tool entry is what the operator edits like any other command.
  const promoteApproval = async (req, password) => {
    if (!config) return;
    const record = config.approvedRequests?.[req.fingerprint];
    const argv = Array.isArray(record?.argv) ? record.argv : [];
    if (!argv.length) {
      setFormError("У одобренного запроса нет сохранённой команды.");
      return;
    }
    setApproving(req.fingerprint);
    setFormError("");
    try {
      const tools = { ...(config.tools || {}) };
      // The name is the address the agent calls, so it must stay the one from
      // the request: a renamed entry (`…_approved`) is a command nobody can
      // reach. A collision is reported instead of silently overwriting.
      const name = String(req.tool || "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
        throw new Error("Имя инструмента нельзя сохранить как команду — задайте её вручную в разделе «Команды».");
      }
      if (tools[name]) {
        throw new Error(`Команда «${name}» уже есть в whitelist. Отредактируйте её в разделе «Команды» или отзовите одобрение.`);
      }

      // A retry carries the original args. When the approved argv ends with
      // them (the usual shape: base command + args), strip them from argv and
      // allow exactly those args back — otherwise the daemon would append them
      // a second time on the retry.
      const requestArgs = (Array.isArray(req.args) ? req.args : []).map(String);
      let baseArgv = argv;
      if (requestArgs.length) {
        const tail = argv.slice(-requestArgs.length);
        const tailMatches =
          tail.length === requestArgs.length && tail.every((value, i) => value === requestArgs[i]);
        if (!tailMatches) {
          throw new Error("Аргументы запроса не совпадают с хвостом одобренной команды — перенесите её вручную в разделе «Команды».");
        }
        baseArgv = argv.slice(0, argv.length - requestArgs.length);
      }

      tools[name] = {
        description: `Скопировано из одобренного запроса${record.approvedAt ? ` ${record.approvedAt}` : ""}`,
        argv: baseArgv,
        ...(requestArgs.length
          ? {
              allowArgs: true,
              argPattern: `^(${requestArgs
                .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
                .join("|")})$`,
            }
          : { allowArgs: false }),
        allowedCwd: req.cwd ? [req.cwd] : [],
        timeoutMs: config.defaultTimeoutMs,
      };

      // Moved, not copied: the operator asked for one command, not the same
      // thing in two lists.
      const approvedRequests = { ...(config.approvedRequests || {}) };
      delete approvedRequests[req.fingerprint];
      const res = await fetch("/api/host-runner/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: { ...config, tools, approvedRequests }, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Не удалось сохранить команду");
      setConfig(data.config);
      setConfigPath(data.configPath || configPath);
      setWritable(Boolean(data.writable));
      setAuthConfigured(Boolean(data.authConfigured));
      notify.success(`Команда ${name} добавлена в whitelist, одобрение снято`);
    } catch (error) {
      setFormError(error.message);
    } finally {
      setApproving("");
    }
  };

  const query = search.trim().toLowerCase();
  // Keep typing responsive: filtering a long list is deferred, and memoised so
  // unrelated state changes (modal, toggles) don't recompute it.
  const deferredQuery = useDeferredValue(query);
  const matches = useCallback(
    (...parts) =>
      !deferredQuery ||
      parts.some((part) => String(part ?? "").toLowerCase().includes(deferredQuery)),
    [deferredQuery],
  );
  const allToolNames = Object.keys(config?.tools || {});
  const toolNames = useMemo(() => {
    const names = Object.keys(config?.tools || {});
    return names.filter((name) => {
      const tool = config.tools[name];
      return matches(name, cmdLines[name], (tool.allowedCwd || []).join(" "), tool.description);
    });
  }, [config, cmdLines, matches]);
  const visiblePending = useMemo(
    () =>
      pending.filter((r) =>
        matches(r.tool, r.cwd, r.reason, Array.isArray(r.args) ? r.args.join(" ") : ""),
      ),
    [pending, matches],
  );

  if (loading)
    return <div className="p-6 text-sm text-text-muted">Загрузка…</div>;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-text-main">
          Команды Host Runner
        </h1>
        <p className="mt-1 text-sm text-text-muted">
          MCP-инструменты <code className="text-text-main">hostrunner_*</code>
          могут запускать только то, что перечислено здесь. Shell нет: каждая
          запись — точный argv, выполняемый на хосте для агента внутри
          контейнера. Пути должны быть абсолютными, а рабочая директория задачи
          должна попадать в один из корней ниже.
        </p>
        {configPath && (
          <p className="mt-2 text-xs text-text-muted">
            Источник: <code className="text-text-main">{configPath}</code>
            {" — "}на хосте, вне этого контейнера
          </p>
        )}
      </div>

      {(loadError || formError) && (
        <Card className="p-4 border border-red-500/40">
          <p className="text-sm text-red-500">{formError || loadError}</p>
        </Card>
      )}

      {authConfigured && !writable && (
        <Card className="p-4 border border-yellow-500/40">
          <p className="text-sm text-yellow-500">
            Демон ответил, но сохранение сейчас отключено. Нажмите «Обновить»,
            чтобы обновить его состояние.
          </p>
        </Card>
      )}

      <Card className="p-4 border border-yellow-500/40">
        <h2 className="text-sm font-semibold text-text-main">
          Запросы на согласование
        </h2>
          <p className="mt-1 text-xs text-text-muted">
            Агент пытался выполнить команду, которой нет в whitelist. Проверьте
            argv и нажмите «Одобрить» — после этого тот же вызов будет разрешён;
            подстановки и wildcards не выдаются.
          </p>
          {visiblePending.length === 0 && (
            <p className="mt-2 text-xs text-text-muted">
              {query
                ? "По этому поиску запросов нет."
                : "Пока запросов нет. Они появятся здесь, когда агент впервые попытается выполнить команду вне whitelist — после этого можно будет одобрить точный argv и повторить вызов."}
            </p>
          )}
          <div className="mt-3 space-y-3">
            {visiblePending.map((req) => {
              const approved = Boolean(
                config?.approvedRequests?.[req.fingerprint],
              );
              return (
                <div key={req.fingerprint} className="rounded-lg border border-border p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-text-main">
                        {String(req.tool || "unknown")}
                      </p>
                      <p className="mt-1 break-all font-mono text-[11px] text-text-muted">
                        cwd: {String(req.cwd || "")}
                      </p>
                      <p className="mt-1 break-all text-[11px] text-text-muted">
                        Причина: {String(req.reason || "")}
                      </p>
                      <p className="mt-1 font-mono text-[10px] text-text-muted">
                        fingerprint: {String(req.fingerprint || "").slice(0, 16)}
                      </p>
                      {config.tools?.[req.tool] && (
                        <p className="mt-1 text-[10px] text-yellow-500/90">
                          Команда «{req.tool}» уже есть в whitelist.
                        </p>
                      )}
                    </div>
                    {approved && <Badge variant="success" size="sm">Одобрено</Badge>}
                  </div>
                  <p className="mt-2 text-[10px] text-text-muted">
                    Подсказка составлена из имени инструмента и аргументов
                    агента — проверьте её. При одобрении команда фиксируется
                    целиком: args повторного вызова не добавляются. Одобренную
                    команду можно поправить, отозвать или скопировать в whitelist.
                  </p>
                  <input
                    value={approvalArgv[req.fingerprint] ?? ""}
                    onChange={(e) =>
                      setApprovalArgv((prev) => ({
                        ...prev,
                        [req.fingerprint]: e.target.value,
                      }))
                    }
                    disabled={approving === req.fingerprint || !writable}
                    placeholder="Точная команда, которую разрешить"
                    className="mt-2 w-full rounded border border-border bg-transparent px-2 py-1 font-mono text-[11px]"
                  />
                  <div className="mt-2 flex flex-wrap gap-2">
                    {approved ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={approving === req.fingerprint || !writable}
                          onClick={() => withPassword("approve", (pwd) => saveApproval(req, pwd))}
                        >
                          Сохранить изменения
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={approving === req.fingerprint || !writable}
                          onClick={() => withPassword("promote", (pwd) => promoteApproval(req, pwd))}
                        >
                          В команды
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={approving === req.fingerprint || !writable}
                          onClick={() => withPassword("revoke", (pwd) => revokeApproval(req, pwd))}
                        >
                          Отозвать
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        disabled={approving === req.fingerprint || !writable}
                        onClick={() => withPassword("approve", (pwd) => approve(req, pwd))}
                      >
                        Одобрить и зафиксировать
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
      </Card>

      {!authConfigured && !loadError && (
        <Card className="p-4 border border-yellow-500/40">
          <p className="text-sm text-yellow-500">
            На хосте нет ключевого материала, сохранять нечего. Запустите{" "}
            <code className="text-text-main">hostrunner-ctl set-password</code>{" "}
            на хосте один раз, затем нажмите «Обновить».
          </p>
        </Card>
      )}

      {/* ── Roots ─────────────────────────────────────────────────────────── */}
      <Card className="p-5 space-y-3">
        <div>
          <h2 className="text-base font-medium text-text-main">
            Разрешённые корни
          </h2>
          <p className="text-sm text-text-muted">
            Задача отклоняется, если её рабочая директория не попадает в один из
            этих путей. Символические ссылки разрешаются заранее, поэтому ссылка
            «наружу» не поможет.
          </p>
        </div>
        <textarea
          value={(config.allowedRoots || []).join("\n")}
          onChange={(e) =>
            // Keep blank lines out: the server treats an empty entry as a
            // malformed path and would reject the whole save.
            patch((prev) => ({
              ...prev,
              allowedRoots: e.target.value.split("\n").filter((s) => s.trim()),
            }))
          }
          rows={Math.max(2, (config.allowedRoots || []).length)}
          spellCheck={false}
          className="w-full rounded-[10px] bg-surface-2 border border-transparent px-3 py-2 font-mono text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
        />
        <p className="text-xs text-text-muted">
          Один абсолютный путь на строку.
        </p>
      </Card>

      {/* ── Godot ───────────────────────────────────────────────────────── */}
      <Card className="p-5 space-y-3">
        <div>
          <h2 className="text-base font-medium text-text-main">
            Godot на хосте
          </h2>
          <p className="text-sm text-text-muted">
            Путь к исполняемому файлу Godot, который используют инструменты{" "}
            <code className="text-text-main">godot_*</code>. Пусто — обёртка
            ищет Godot сама (PATH, <code className="text-text-main">~/Programs/Godot</code>,{" "}
            <code className="text-text-main">~/Applications</code>, Flatpak Godots).
          </p>
        </div>
        <Input
          label="Бинарник Godot (GODOT_BIN)"
          value={config.godotBin || ""}
          onChange={(e) => patch((prev) => ({ ...prev, godotBin: e.target.value }))}
          placeholder="/home/maxim/.var/app/…/Godot_v4.8-stable_linux.x86_64"
          hint="Абсолютный путь на хосте. Передаётся как GODOT_BIN инструментам godot_* и host_preflight; неверный путь явно виден в ошибке godot_version."
          inputClassName="font-mono"
        />
      </Card>

      {/* ── Commands ──────────────────────────────────────────────────────── */}
      <Card className="p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-medium text-text-main">Команды</h2>
            <p className="text-sm text-text-muted">
              {toolNames.length
                ? `${query ? `${toolNames.length} из ${allToolNames.length} ` : `${toolNames.length} `}${toolNames.length === 1 ? "команда" : toolNames.length < 5 ? "команды" : "команд"} доступно агентам.`
                : "Список пуст — демон не стартует, пока не появится хотя бы одна команда."}
            </p>
          </div>
          <div className="flex items-end gap-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="поиск: имя, argv, cwd"
              inputClassName="font-mono w-56"
            />
            <Input
              value={newToolName}
              onChange={(e) => setNewToolName(e.target.value)}
              placeholder="имя_новой_команды"
              inputClassName="font-mono w-52"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTool();
                }
              }}
            />
            <Button variant="secondary" icon="add" onClick={addTool}>
              Добавить
            </Button>
          </div>
        </div>

        {!toolNames.length && (
          <p className="text-sm text-text-muted">
            Ничего не зарегистрировано. Агенты будут получать ошибку от{" "}
            <code className="text-text-main">hostrunner_run</code>, пока вы не
            добавите хотя бы одну команду.
          </p>
        )}

        <div className="space-y-4">
          {toolNames.map((name) => {
            const tool = config.tools[name];
            return (
              <div
                key={name}
                className="rounded-[10px] border border-surface-3 p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono font-medium text-text-main truncate">
                      {name}
                    </span>
                    <Badge
                      variant={tool.enabled === false ? "default" : "success"}
                    >
                      {tool.enabled === false ? "отключён" : "включён"}
                    </Badge>
                    {argvError[name] && (
                      <Badge variant="error">неверная команда</Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <Toggle
                      checked={tool.enabled !== false}
                      onChange={(v) => patchTool(name, { enabled: v })}
                      size="sm"
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="delete"
                      onClick={() => removeTool(name)}
                    >
                      Удалить
                    </Button>
                  </div>
                </div>

                <Input
                  key={`${name}-desc-${tool.description || ""}`}
                  label="Описание"
                  defaultValue={tool.description || ""}
                  onBlur={(e) => {
                    if (e.target.value === (tool.description || "")) return;
                    setDirty(true);
                    patchTool(name, { description: e.target.value });
                  }}
                  placeholder="Что делает эта команда"
                />

                <Input
                  key={`${name}-cmd-${cmdLines[name] ?? ""}`}
                  label="Команда"
                  required
                  defaultValue={cmdLines[name] ?? ""}
                  onBlur={(e) => {
                    if (e.target.value === (cmdLines[name] ?? "")) return;
                    setDirty(true);
                    setFormError("");
                    setCmdLines((prev) => ({ ...prev, [name]: e.target.value }));
                  }}
                  error={argvError[name]}
                  hint="Точный argv, без shell. Кавычки группируют один аргумент: vendor/bin/phpstan analyse --level=max"
                  inputClassName="font-mono"
                  placeholder="npx playwright test"
                />

                <div className="grid gap-3 sm:grid-cols-2">
                  <Input
                    key={`${name}-timeout-${tool.timeoutMs ?? ""}`}
                    label="Таймаут (мс)"
                    type="number"
                    min={1000}
                    defaultValue={tool.timeoutMs ?? ""}
                    onBlur={(e) => {
                      const next = e.target.value ? Number(e.target.value) : undefined;
                      if (next === tool.timeoutMs) return;
                      setDirty(true);
                      patchTool(name, { timeoutMs: next });
                    }}
                    hint={`По умолчанию ${config.defaultTimeoutMs ?? 900000} мс`}
                  />
                  <Input
                    key={`${name}-pattern-${tool.argPattern || ""}`}
                    label="Шаблон аргументов"
                    defaultValue={tool.argPattern || ""}
                    onBlur={(e) => {
                      if (e.target.value === (tool.argPattern || "")) return;
                      setDirty(true);
                      patchTool(name, { argPattern: e.target.value });
                    }}
                    hint="Регулярное выражение, которому должен соответствовать каждый дополнительный аргумент. Пусто = любой аргумент."
                    inputClassName="font-mono"
                    disabled={tool.allowArgs === false}
                  />
                </div>

                <div className="flex items-center justify-between gap-3 rounded-[10px] border border-surface-3 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-text-main">
                      Принимать аргументы от агента
                    </p>
                    <p className="text-xs text-text-muted">
                      Выкл = только фиксированный argv. Демон отклоняет любой
                      дополнительный аргумент, чтобы инструмент не стал вторым
                      способом запускать произвольные команды.
                    </p>
                  </div>
                  <Toggle
                    checked={tool.allowArgs !== false}
                    onChange={(v) => patchTool(name, { allowArgs: v })}
                    size="sm"
                  />
                </div>

                <div>
                  <label className="text-sm font-medium text-text-main">
                    Дополнительное окружение
                  </label>
                  <textarea
                    key={`${name}-env-${envText[name] ?? ""}`}
                    defaultValue={envText[name] ?? ""}
                    onBlur={(e) => {
                      if (e.target.value === (envText[name] ?? "")) return;
                      setDirty(true);
                      setEnvText((prev) => ({ ...prev, [name]: e.target.value }));
                    }}
                    rows={Math.max(2, lines(envText[name] ?? "").length)}
                    spellCheck={false}
                    placeholder={"CI=1\nDEBUG=0"}
                    className="mt-1.5 w-full rounded-[10px] bg-surface-2 border border-transparent px-3 py-2 font-mono text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <p className="mt-1 text-xs text-text-muted">
                    Одна строка{" "}
                    <code className="text-text-main">KEY=value</code>,
                    добавляется поверх унаследованного allowlist.
                  </p>
                </div>

                <div>
                  <label className="text-sm font-medium text-text-main">
                    Рабочие директории для этой команды
                  </label>
                  <textarea
                    key={`${name}-cwd-${cwdText[name] ?? ""}`}
                    defaultValue={cwdText[name] ?? ""}
                    onBlur={(e) => {
                      if (e.target.value === (cwdText[name] ?? "")) return;
                      setDirty(true);
                      setCwdText((prev) => ({ ...prev, [name]: e.target.value }));
                    }}
                    rows={Math.max(2, lines(cwdText[name] ?? "").length)}
                    spellCheck={false}
                    placeholder="/home/maxim/Projects/my-app"
                    className="mt-1.5 w-full rounded-[10px] bg-surface-2 border border-transparent px-3 py-2 font-mono text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <p className="mt-1 text-xs text-text-muted">
                    Один абсолютный путь на строку. Оставьте пустым, чтобы
                    унаследовать глобальные разрешённые корни.
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* ── Limits ────────────────────────────────────────────────────────── */}
      <Card className="p-5 space-y-4">
        <div>
          <h2 className="text-base font-medium text-text-main">
            Очередь и лимиты
          </h2>
          <p className="text-sm text-text-muted">
            Ограничения, не дающие плохо ведущему себя агенту заполнить диск
            daemon&apos;s memory.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {NUMERIC_FIELDS.map((field) => (
            <Input
              key={field.key}
              label={field.label}
              type="number"
              value={config[field.key] ?? ""}
              onChange={(e) =>
                patch((prev) => ({
                  ...prev,
                  [field.key]:
                    e.target.value === "" ? undefined : Number(e.target.value),
                }))
              }
              hint={field.hint}
            />
          ))}
          <Input
            label="Журнал аудита"
            value={config.auditFile || ""}
            onChange={(e) =>
              patch((prev) => ({ ...prev, auditFile: e.target.value }))
            }
            hint="JSONL-файл, записывающий каждую выполненную задачу. Пусто = без журнала."
            inputClassName="font-mono"
          />
        </div>
        <div>
          <label className="text-sm font-medium text-text-main">
            Разрешённое окружение
          </label>
          <textarea
            value={(config.envAllowlist || []).join("\n")}
            onChange={(e) =>
              patch((prev) => ({
                ...prev,
                envAllowlist: e.target.value
                  .split("\n")
                  .filter((s) => s.trim()),
              }))
            }
            rows={Math.max(3, (config.envAllowlist || []).length)}
            spellCheck={false}
            className="mt-1.5 w-full rounded-[10px] bg-surface-2 border border-transparent px-3 py-2 font-mono text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          />
          <p className="mt-1 text-xs text-text-muted">
            Хостовые переменные, копируемые в задачу. Всё, что не указано — в
            том числе секреты из <code className="text-text-main">.env</code> —
            никогда не попадает в команду.
          </p>
        </div>
      </Card>

      {/* ── Сохранение ──────────────────────────────────────────────────────────── */}
      <Card className="p-5 space-y-4">
        <div>
          <h2 className="text-base font-medium text-text-main">Сохранение</h2>
          <p className="text-sm text-text-muted">
            Сохранение подписывается паролем дашборда: модалка запросит его в
            момент сохранения. Пароль не хранится на странице и проверяется и
            здесь, и на хосте.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Button
            onClick={() => withPassword("save", save)}
            disabled={saving || !writable || !dirty}
            loading={saving}
          >
            {saving ? "Сохранение…" : "Сохранить whitelist"}
          </Button>
          {dirty && (
            <span className="text-sm text-text-muted">
              Несохранённые изменения
            </span>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              setLoading(true);
              setFormError("");
              setRefreshKey((k) => k + 1);
            }}
            disabled={saving}
          >
            Обновить
          </Button>
        </div>
      </Card>

      <PasswordModal
        prompt={passwordPrompt}
        busy={saving || Boolean(approving)}
        onClose={() => setPasswordPrompt(null)}
        onSubmit={(password) => {
          const action = passwordPrompt?.action;
          setPasswordPrompt(null);
          if (action) action(password);
        }}
      />
    </div>
  );
}

/**
 * Password prompt in its own component.
 *
 * The input state lives here, not in HostRunnerClient: the page renders dozens
 * of command cards, and a controlled input in the parent re-rendered all of
 * them on every keystroke until the browser froze. Local state confines a
 * keystroke to this modal.
 */
function PasswordModal({ prompt, busy, onClose, onSubmit }) {
  const [password, setPassword] = useState("");

  const close = () => {
    setPassword("");
    onClose();
  };
  const submit = () => {
    if (!password || busy) return;
    const value = password;
    setPassword("");
    onSubmit(value);
  };

  return (
    <Modal isOpen={Boolean(prompt)} onClose={close} title="Пароль дашборда" size="sm">
      <div className="space-y-3">
        <p className="text-xs text-text-muted">
          {prompt?.kind === "save"
            ? "Пароль нужен, чтобы подписать правку whitelist. Он проверяется здесь и на хосте."
            : "Пароль нужен, чтобы подписать изменение одобрений и whitelist на хосте."}
        </p>
        <input
          autoFocus
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          placeholder="Пароль дашборда"
          className="w-full rounded border border-border bg-transparent px-2 py-2 text-sm"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            Отмена
          </Button>
          <Button disabled={!password || busy} onClick={submit}>
            Подтвердить
          </Button>
        </div>
      </div>
    </Modal>
  );
}
