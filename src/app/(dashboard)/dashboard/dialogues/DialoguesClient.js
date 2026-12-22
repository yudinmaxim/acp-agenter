"use client";

import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, Input } from "@/shared/components";
import MarkdownContent from "@/shared/components/MarkdownContent";
import { cn } from "@/shared/utils/cn";

const PAGE_SIZE = 100;

function basename(value) {
  const parts = String(value || "").split("/").filter(Boolean);
  return parts[parts.length - 1] || value || "No project";
}

function relativeTime(value) {
  if (!value) return "";
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return String(value);
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(value).toLocaleDateString();
}

function fullTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function providerName(providerId, info) {
  return info?.label || providerId || "Unknown agent";
}

function ProviderBadge({ providerId, info }) {
  const variant = !info?.registered || info?.disabled
    ? "default"
    : info?.installed === false
      ? "warning"
      : "primary";
  return (
    <Badge size="sm" variant={variant}>
      {providerName(providerId, info)}
    </Badge>
  );
}

function ProviderStatus({ info }) {
  if (!info) return null;
  if (!info.registered) return <Badge size="sm" variant="warning">unregistered</Badge>;
  if (info.disabled) return <Badge size="sm" variant="default">disabled</Badge>;
  if (info.installed === false) return <Badge size="sm" variant="warning" icon="warning">not installed here</Badge>;
  if (info.installed === true) return <Badge size="sm" variant="success" dot>available here</Badge>;
  return null;
}

function MessageBubble({ message }) {
  const isUser = message.role === "user";
  const author = isUser ? "You" : message.agent ? `@${message.agent}` : "Agent";
  return (
    <div className={cn("flex", isUser ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "min-w-0 max-w-[94%] sm:max-w-[85%] rounded-[14px] px-3.5 py-2.5 text-sm leading-relaxed",
          "break-words",
          isUser
            ? "whitespace-pre-wrap bg-brand-500 text-white rounded-br-[4px]"
            : "bg-surface-2 text-text-main border border-border-subtle rounded-bl-[4px]",
        )}
      >
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide opacity-70">
          {author}
        </div>
        {isUser ? message.text : <MarkdownContent text={message.text} />}
      </div>
    </div>
  );
}

function LoadingRow({ label = "Loading…" }) {
  return (
    <div className="flex items-center justify-center gap-2 p-6 text-sm text-text-muted">
      <span className="material-symbols-outlined animate-spin text-[18px]">progress_activity</span>
      {label}
    </div>
  );
}

async function loadDialogueDetailRequest(id) {
  const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(id)}`, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function readSseStream(response, onEvent) {
  if (!response.body) throw new Error("Streaming response body unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const emitBlock = (block) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;
    try {
      onEvent(JSON.parse(data));
    } catch {
      /* ignore malformed frame */
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      emitBlock(block);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) emitBlock(buffer);
}

export default function DialoguesClient() {
  const [dialogues, setDialogues] = useState([]);
  const [total, setTotal] = useState(0);
  const [projects, setProjects] = useState([]);
  const [providers, setProviders] = useState({});
  const [agents, setAgents] = useState([]);
  const [cwd, setCwd] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [lastUpdated, setLastUpdated] = useState(null);

  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [pendingUser, setPendingUser] = useState(null);
  const [streamingText, setStreamingText] = useState("");
  const [streamAgent, setStreamAgent] = useState("");
  const [teamStatus, setTeamStatus] = useState("");

  const [team, setTeam] = useState(null);
  const [teamMeta, setTeamMeta] = useState(null); // { source, file, error }
  const [teamEditorOpen, setTeamEditorOpen] = useState(false);
  const [teamDraft, setTeamDraft] = useState(null);
  const [teamSaving, setTeamSaving] = useState(false);
  const [teamError, setTeamError] = useState("");

  const listLimitRef = useRef(PAGE_SIZE);
  const listSeqRef = useRef(0);
  const messagesRef = useRef(null);
  const selectedIdRef = useRef(null);
  const sendingRef = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(queryInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const seq = ++listSeqRef.current;
    let cancelled = false;
    listLimitRef.current = PAGE_SIZE;

    const params = new URLSearchParams();
    if (cwd) params.set("cwd", cwd);
    if (query) params.set("q", query);

    const load = async (silent) => {
      if (!silent) {
        setLoading(true);
        setError("");
      }
      try {
        const requestParams = new URLSearchParams(params);
        requestParams.set("limit", String(listLimitRef.current));
        requestParams.set("offset", "0");
        const res = await fetch(`/api/acp-dialogues?${requestParams.toString()}`, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (cancelled || seq !== listSeqRef.current) return;
        setDialogues(Array.isArray(data.dialogues) ? data.dialogues : []);
        setTotal(Number(data.total) || 0);
        setProjects(Array.isArray(data.projects) ? data.projects : []);
        setProviders((prev) => ({ ...prev, ...(data.providers || {}) }));
        if (Array.isArray(data.agents)) setAgents(data.agents);
        setLastUpdated(new Date());
      } catch (err) {
        if (cancelled || seq !== listSeqRef.current) return;
        if (!silent) setError(String(err?.message || err));
      } finally {
        if (!cancelled && seq === listSeqRef.current && !silent) setLoading(false);
      }
    };

    load(false);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, 10000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [cwd, query, reloadToken]);

  useEffect(() => {
    if (!selectedId) return undefined;
    let cancelled = false;

    const load = async (silent) => {
      try {
        const data = await loadDialogueDetailRequest(selectedId);
        if (!cancelled) setDetail(data);
      } catch (err) {
        if (!cancelled && !silent) setDetailError(String(err?.message || err));
      } finally {
        if (!cancelled && !silent) setDetailLoading(false);
      }
    };

    load(false);
    const timer = setInterval(() => {
      // While a web prompt is streaming, local optimistic messages are the
      // source of truth; polling would show the persisted user turn early.
      if (document.visibilityState === "visible" && !sendingRef.current) load(true);
    }, 5000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedId]);

  // Team roster for the selected dialogue — fetched once per selection and
  // after edits; the prompt runtime re-reads it per request anyway.
  useEffect(() => {
    if (!selectedId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(selectedId)}/team`, { cache: "no-store" });
        const data = await res.json();
        if (!cancelled && res.ok) {
          setTeam(data.team || null);
          setTeamMeta({ source: data.source || null, file: data.file || null, error: data.error || null, teamMode: data.teamMode ?? null });
        }
      } catch { /* team is optional */ }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, reloadToken]);

  const selectDialogue = (id) => {
    if (id === selectedId) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setDetail(null);
    setDetailError("");
    setDetailLoading(true);
    setSendError("");
    setDraft("");
    setTeam(null);
    setTeamMeta(null);
    setTeamEditorOpen(false);
    setTeamDraft(null);
    setTeamError("");
  };

  const closeDialogue = () => {
    selectedIdRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setDetailError("");
    setDetailLoading(false);
    setSendError("");
    setDraft("");
    setTeam(null);
    setTeamMeta(null);
    setTeamEditorOpen(false);
    setTeamDraft(null);
    setTeamError("");
  };

  const loadMore = async () => {
    if (loadingMore || dialogues.length >= total) return;
    setLoadingMore(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (cwd) params.set("cwd", cwd);
      if (query) params.set("q", query);
      params.set("limit", String(PAGE_SIZE));
      params.set("offset", String(dialogues.length));
      const res = await fetch(`/api/acp-dialogues?${params.toString()}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setDialogues((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const next = (Array.isArray(data.dialogues) ? data.dialogues : []).filter((item) => !seen.has(item.id));
        const merged = [...prev, ...next];
        listLimitRef.current = Math.max(PAGE_SIZE, merged.length);
        return merged;
      });
      setTotal(Number(data.total) || 0);
      setProjects(Array.isArray(data.projects) ? data.projects : []);
      setProviders((prev) => ({ ...prev, ...(data.providers || {}) }));
      if (Array.isArray(data.agents)) setAgents(data.agents);
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setLoadingMore(false);
    }
  };

  const selectedSummary = dialogues.find((item) => item.id === selectedId) || null;
  const dialogue = detail?.dialogue || null;
  const providerInfo = detail?.provider || (dialogue?.provider ? providers[dialogue.provider] : null);
  const heading = dialogue?.messages?.find((m) => m.role === "user")?.text
    || selectedSummary?.title
    || (dialogue?.id ? "Dialogue" : "");

  const pendingForDialogue = pendingUser && pendingUser.dialogueId === dialogue?.id ? pendingUser : null;
  const renderedMessages = Array.isArray(dialogue?.messages) ? [...dialogue.messages] : [];
  if (pendingForDialogue) {
    renderedMessages.push({ role: "user", text: pendingForDialogue.text });
  }
  const showWorking = Boolean(pendingForDialogue && !streamingText);

  // Effective team mode: explicit flag wins; unset means "auto" — the team
  // runtime runs whenever a roster exists (legacy behaviour).
  const teamModeOn = teamMeta?.teamMode === true
    || (teamMeta?.teamMode == null && Boolean(team?.roster?.length));

  const toggleTeamMode = async () => {
    if (!dialogue?.id || teamSaving) return;
    const next = !teamModeOn;
    setTeamSaving(true);
    setTeamError("");
    try {
      const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(dialogue.id)}/team`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setTeamMeta((p) => ({ ...(p || {}), teamMode: next }));
      setReloadToken((n) => n + 1);
    } catch (err) {
      setTeamError(String(err?.message || err));
    } finally {
      setTeamSaving(false);
    }
  };

  // Team dialogues route through the orchestration runtime: the dialogue's
  // own provider badge is irrelevant, member providers are validated
  // server-side per prompt.
  const isTeamDialogue = Boolean(team?.roster?.length) && teamModeOn;
  let promptDisabledReason = "";
  if (isTeamDialogue) {
    if (!team.roster.length) promptDisabledReason = "Team roster is empty";
  } else if (!providerInfo) promptDisabledReason = "Agent metadata unavailable";
  else if (!providerInfo.registered || !providerInfo.isAcp) promptDisabledReason = "This provider is not a registered ACP agent";
  else if (providerInfo.disabled) promptDisabledReason = "This agent is disabled in AcpAgenter";
  else if (providerInfo.installed !== true) promptDisabledReason = "This agent is not installed on this machine";
  const canSendPrompt = Boolean(dialogue?.id) && !promptDisabledReason;

  const openTeamEditor = () => {
    setTeamError("");
    setTeamDraft(
      team
        ? {
            name: team.name || "",
            lead: team.lead || "",
            roster: (team.roster || []).map((m) => ({
              name: m.name || "",
              provider: m.provider || "",
              model: m.model || "",
              rolePrompt: m.rolePrompt || "",
            })),
          }
        : { name: "", lead: "", roster: [{ name: "", provider: "", model: "", rolePrompt: "" }] },
    );
    setTeamEditorOpen(true);
  };

  const patchTeamMember = (index, patch) => {
    setTeamDraft((prev) => ({
      ...prev,
      roster: prev.roster.map((m, i) => (i === index ? { ...m, ...patch } : m)),
    }));
  };

  const saveTeam = async () => {
    if (!teamDraft || teamSaving || !dialogue?.id) return;
    const roster = (teamDraft.roster || [])
      .map((m) => ({
        name: String(m.name || "").trim(),
        provider: String(m.provider || "").trim(),
        ...(String(m.model || "").trim() ? { model: String(m.model).trim() } : {}),
        ...(String(m.rolePrompt || "").trim() ? { rolePrompt: String(m.rolePrompt).trim() } : {}),
      }))
      .filter((m) => m.name || m.provider);
    setTeamSaving(true);
    setTeamError("");
    try {
      const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(dialogue.id)}/team`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: teamDraft.name || undefined,
          lead: teamDraft.lead || null,
          roster,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setTeam(data.team || null);
      setTeamEditorOpen(false);
      setTeamDraft(null);
      setReloadToken((n) => n + 1);
    } catch (err) {
      setTeamError(String(err?.message || err));
    } finally {
      setTeamSaving(false);
    }
  };

  // Overwrite the DB roster with the project's .acp-agenter/team.json.
  const resyncTeam = async () => {
    if (!dialogue?.id || teamSaving) return;
    setTeamSaving(true);
    setTeamError("");
    try {
      const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(dialogue.id)}/team`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setTeam(data.team || null);
      setTeamMeta((p) => ({ ...(p || {}), source: "file", file: p?.file || null }));
      setTeamEditorOpen(false);
      setTeamDraft(null);
      setReloadToken((n) => n + 1);
    } catch (err) {
      setTeamError(String(err?.message || err));
    } finally {
      setTeamSaving(false);
    }
  };

  const removeTeam = async () => {
    if (!dialogue?.id || teamSaving) return;
    setTeamSaving(true);
    setTeamError("");
    try {
      const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(dialogue.id)}/team`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setTeam(null);
      setTeamEditorOpen(false);
      setTeamDraft(null);
      setReloadToken((n) => n + 1);
    } catch (err) {
      setTeamError(String(err?.message || err));
    } finally {
      setTeamSaving(false);
    }
  };

  const sendPrompt = async (event) => {
    event?.preventDefault?.();
    const text = draft.trim();
    if (!text || sending || sendingRef.current || !dialogue?.id || !canSendPrompt) return;
    const dialogueId = dialogue.id;

    sendingRef.current = true;
    setSending(true);
    setSendError("");
    setDraft("");
    setPendingUser({ dialogueId, text });
    setStreamingText("");
    setStreamAgent("");
    setTeamStatus("");

    try {
      const res = await fetch(`/api/acp-dialogues/${encodeURIComponent(dialogueId)}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ text }),
      });
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok || !contentType.includes("text/event-stream")) {
        let message = `HTTP ${res.status}`;
        try {
          const data = await res.json();
          if (data?.error) message = data.error;
        } catch { /* ignore non-json error */ }
        throw new Error(message);
      }

      let streamError = "";
      const teamEventText = (evt) => {
        switch (evt.event) {
          case "route":
            return `→ ${(evt.recipients || []).map((n) => `@${n}`).join(", ") || "team"}`;
          case "member_start":
            return `@${evt.agent} working (${evt.kind === "mail" ? "mail" : "task"})…`;
          case "member_done":
            return `@${evt.agent} done`;
          case "member_error":
            return `@${evt.agent} failed: ${evt.message || "error"}`;
          case "limit":
            return `limit: ${evt.reason}`;
          default:
            return "";
        }
      };
      await readSseStream(res, (evt) => {
        if (!evt || typeof evt !== "object") return;
        if (evt.type === "chunk" && typeof evt.text === "string") {
          if (evt.agent) setStreamAgent(evt.agent);
          setStreamingText((prev) => prev + evt.text);
        } else if (evt.type === "team") {
          const line = teamEventText(evt);
          if (line) setTeamStatus(line);
        } else if (evt.type === "error") {
          streamError = evt.message || "Agent failed";
        }
      });

      let fresh = null;
      try {
        fresh = await loadDialogueDetailRequest(dialogueId);
      } catch { /* keep last known detail */ }
      if (selectedIdRef.current === dialogueId) {
        if (fresh) setDetail(fresh);
        setPendingUser(null);
        setStreamingText("");
        setStreamAgent("");
        setTeamStatus("");
        if (streamError) {
          setSendError(streamError);
          setDraft((current) => current || text);
        }
        setReloadToken((n) => n + 1);
      } else {
        setPendingUser(null);
        setStreamingText("");
        setStreamAgent("");
        setTeamStatus("");
      }
    } catch (err) {
      let fresh = null;
      try {
        fresh = await loadDialogueDetailRequest(dialogueId);
      } catch { /* keep last known detail */ }
      if (selectedIdRef.current === dialogueId) {
        if (fresh) setDetail(fresh);
        setSendError(String(err?.message || err));
        setDraft((current) => current || text);
        setReloadToken((n) => n + 1);
      }
      setPendingUser(null);
      setStreamingText("");
      setStreamAgent("");
      setTeamStatus("");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  useEffect(() => {
    if (!selectedId) return undefined;
    const frame = requestAnimationFrame(() => {
      const el = messagesRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedId, dialogue?.id, renderedMessages.length, pendingForDialogue, streamingText, sending]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-text-main">
            <span className="material-symbols-outlined text-[26px] text-brand-500">forum</span>
            Dialogues
          </h1>
          <p className="mt-1 text-sm text-text-muted">
            Agent sessions stored on this machine. Open this page from another device on your network.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {lastUpdated && (
            <span className="hidden text-xs text-text-muted sm:inline">
              Updated {fullTime(lastUpdated)}
            </span>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={loading}
            onClick={() => setReloadToken((n) => n + 1)}
          >
            Refresh
          </Button>
        </div>
      </div>

      {agents.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-text-muted">Agents on this host:</span>
          {agents.map((agent) => (
            <span
              key={agent.id}
              title={agent.installed ? "Installed on this machine" : "Not installed on this machine"}
            >
              <Badge
                size="sm"
                variant={agent.disabled ? "default" : agent.installed ? "success" : "warning"}
                dot
              >
                {agent.label}
                {!agent.disabled && agent.installed === false ? " · missing" : ""}
              </Badge>
            </span>
          ))}
        </div>
      )}

      {error && (
        <div className="rounded-[10px] border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-[minmax(280px,360px)_minmax(0,1fr)] md:items-start">
        <Card
          padding="none"
          className={cn(
            "flex-col overflow-hidden md:h-[calc(100vh-190px)]",
            selectedId ? "hidden md:flex" : "flex",
          )}
        >
          <div className="space-y-2 border-b border-border-subtle p-3">
            <Input
              placeholder="Search dialogues…"
              icon="search"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
            />
            <div className="relative">
              <select
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                className="w-full appearance-none rounded-[10px] border border-transparent bg-surface-2 py-2.5 pl-3 pr-9 text-[16px] text-text-main focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30 sm:text-sm"
              >
                <option value="">All projects ({projects.length})</option>
                {projects.map((project) => (
                  <option key={project.cwd} value={project.cwd}>
                    {basename(project.cwd)} ({project.count}) — {project.cwd}
                  </option>
                ))}
              </select>
              <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-text-muted">
                <span className="material-symbols-outlined text-[20px]">expand_more</span>
              </span>
            </div>
          </div>

          <div className="border-b border-border-subtle px-3 py-2 text-xs text-text-muted">
            {loading && !dialogues.length ? "Loading…" : `${total} dialogue${total === 1 ? "" : "s"}`}
          </div>

          <div className="custom-scrollbar min-h-0 flex-1 divide-y divide-border-subtle overflow-y-auto">
            {loading && !dialogues.length ? (
              <LoadingRow />
            ) : dialogues.length === 0 ? (
              <div className="p-6 text-center text-sm text-text-muted">
                {query || cwd ? "No dialogues match these filters." : "No ACP dialogues yet."}
              </div>
            ) : (
              dialogues.map((item) => {
                const info = providers[item.provider];
                const active = item.id === selectedId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => selectDialogue(item.id)}
                    className={cn(
                      "block w-full px-3 py-3 text-left transition-colors hover:bg-surface-2/60",
                      active && "bg-primary/10",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-text-main">
                        {item.title}
                      </span>
                      <span
                        className="shrink-0 text-[11px] text-text-muted"
                        title={fullTime(item.updatedAt)}
                      >
                        {relativeTime(item.updatedAt)}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 break-words text-xs text-text-muted">
                      {item.preview || "No messages stored"}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <ProviderBadge providerId={item.provider} info={info} />
                      {item.currentModel && (
                        <span className="max-w-full truncate text-[11px] text-text-muted">
                          {item.currentModel}
                        </span>
                      )}
                      <span className="text-[11px] text-text-muted">
                        {item.messageCount} msg
                      </span>
                    </div>
                    <div
                      className="mt-1 truncate text-[11px] text-text-muted/75"
                      title={item.cwd || ""}
                    >
                      {basename(item.cwd)}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {dialogues.length < total && (
            <div className="border-t border-border-subtle p-3">
              <Button
                variant="secondary"
                size="sm"
                fullWidth
                loading={loadingMore}
                onClick={loadMore}
              >
                Load more ({total - dialogues.length})
              </Button>
            </div>
          )}
        </Card>

        <Card
          padding="none"
          className={cn(
            "flex-col overflow-hidden md:h-[calc(100vh-190px)]",
            selectedId ? "flex min-h-[60vh]" : "hidden md:flex",
          )}
        >
          {!selectedId ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-text-muted">
              <span className="material-symbols-outlined text-[36px]">forum</span>
              <p className="text-sm">Select a dialogue to read the conversation.</p>
            </div>
          ) : detailLoading && !dialogue ? (
            <LoadingRow label="Loading dialogue…" />
          ) : detailError ? (
            <div className="p-4">
              <div className="rounded-[10px] border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
                {detailError}
              </div>
            </div>
          ) : !dialogue ? (
            <div className="p-6 text-center text-sm text-text-muted">Dialogue not found.</div>
          ) : (
            <>
              <div className="flex flex-col gap-3 border-b border-border-subtle p-4">
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    onClick={closeDialogue}
                    className="mt-0.5 rounded-lg p-1 text-text-muted hover:bg-surface-2 hover:text-text-main md:hidden"
                    aria-label="Back to dialogues"
                  >
                    <span className="material-symbols-outlined text-[20px]">arrow_back</span>
                  </button>
                  <div className="min-w-0 flex-1">
                    <h2 className="line-clamp-2 break-words text-base font-semibold text-text-main">
                      {heading}
                    </h2>
                    <p className="mt-0.5 truncate text-xs text-text-muted" title={dialogue.cwd || ""}>
                      {dialogue.cwd || "No project folder"}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <ProviderBadge providerId={dialogue.provider} info={providerInfo} />
                  <ProviderStatus info={providerInfo} />
                  {dialogue.currentModel && (
                    <span className="break-all text-xs text-text-muted">{dialogue.currentModel}</span>
                  )}
                  <span className="text-xs text-text-muted" title={fullTime(dialogue.updatedAt)}>
                    {relativeTime(dialogue.updatedAt)}
                  </span>
                  {dialogue.executionMode && (
                    <Badge size="sm">{dialogue.executionMode}</Badge>
                  )}
                  {dialogue.skillId && dialogue.skillId !== "none" && (
                    <Badge size="sm" variant="info" icon="extension">{dialogue.skillId}</Badge>
                  )}
                </div>
                <div className="rounded-[10px] border border-border-subtle bg-surface-2/60 px-3 py-2">
                  {team ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant="info" icon="groups">
                        team: {team.name || "team"}
                      </Badge>
                      {teamMeta?.source === "file" && (
                        <span title={teamMeta?.file?.path || ".acp-agenter/team.json"}>
                          <Badge size="sm" variant="default">from file</Badge>
                        </span>
                      )}
                      {(team.roster || []).map((m) => (
                        <span key={m.name} title={m.provider}>
                          <Badge
                            size="sm"
                            variant={m.name === team.lead ? "primary" : "default"}
                          >
                            @{m.name}
                            {m.name === team.lead ? " · lead" : ""}
                          </Badge>
                        </span>
                      ))}
                      <span className="ml-auto flex items-center gap-1">
                        <Button
                          variant={teamModeOn ? "secondary" : "ghost"}
                          size="sm"
                          onClick={toggleTeamMode}
                          loading={teamSaving}
                          title={teamModeOn ? "Team mode on — prompts orchestrate the roster. Click to run single-agent." : "Team mode off — prompts go to the dialogue's own agent. Click to orchestrate the roster."}
                        >
                          mode: {teamModeOn ? "on" : "off"}
                        </Button>
                        {teamMeta?.file && !teamMeta.file.error && (
                          <Button variant="ghost" size="sm" onClick={resyncTeam} loading={teamSaving} title={teamMeta.file.path || ".acp-agenter/team.json"}>
                            sync file
                          </Button>
                        )}
                        <Button variant="ghost" size="sm" onClick={openTeamEditor}>
                          edit
                        </Button>
                        <Button variant="ghost" size="sm" onClick={removeTeam} loading={teamSaving}>
                          disband
                        </Button>
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 text-xs text-text-muted">
                      <span className="material-symbols-outlined text-[16px]">groups</span>
                      {teamMeta?.source === "file-error"
                        ? `Project team file rejected: ${teamMeta?.error || "invalid"}`
                        : "No agent team on this dialogue."}
                      {!teamMeta?.file && (
                        <Button variant="secondary" size="sm" onClick={openTeamEditor}>
                          create team
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={toggleTeamMode}
                        loading={teamSaving}
                        title="Toggle team mode for this dialogue"
                      >
                        mode: {teamModeOn ? "on" : "off"}
                      </Button>
                    </div>
                  )}
                  {teamError && (
                    <div className="mt-2 rounded-[8px] border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-600 dark:text-red-400">
                      {teamError}
                    </div>
                  )}
                </div>
                {teamEditorOpen && teamDraft && (
                  <div className="space-y-2 rounded-[10px] border border-border-subtle bg-surface-2/60 p-3">
                    <div className="flex items-center gap-2">
                      <Input
                        placeholder="Team name"
                        value={teamDraft.name}
                        onChange={(e) => setTeamDraft((p) => ({ ...p, name: e.target.value }))}
                        className="max-w-[220px]"
                      />
                      <label className="flex items-center gap-1.5 text-xs text-text-muted">
                        lead
                        <select
                          value={teamDraft.lead}
                          onChange={(e) => setTeamDraft((p) => ({ ...p, lead: e.target.value }))}
                          className="rounded-[8px] border border-transparent bg-surface-2 px-2 py-1.5 text-[13px] text-text-main focus:border-brand-500/40 focus:outline-none"
                        >
                          <option value="">none</option>
                          {(teamDraft.roster || []).map((m) => (
                            <option key={m.name} value={m.name} disabled={!m.name}>
                              {m.name || "(unnamed)"}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {(teamDraft.roster || []).map((m, index) => (
                      <div key={index} className="grid grid-cols-[110px_150px_120px_minmax(0,1fr)_28px] items-center gap-1.5">
                        <Input
                          placeholder="name"
                          value={m.name}
                          onChange={(e) => patchTeamMember(index, { name: e.target.value })}
                        />
                        <select
                          value={m.provider}
                          onChange={(e) => patchTeamMember(index, { provider: e.target.value })}
                          className="rounded-[8px] border border-transparent bg-surface-2 px-2 py-1.5 text-[13px] text-text-main focus:border-brand-500/40 focus:outline-none"
                        >
                          <option value="">provider…</option>
                          {agents.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.label || a.id}
                            </option>
                          ))}
                        </select>
                        <Input
                          placeholder="model"
                          value={m.model}
                          onChange={(e) => patchTeamMember(index, { model: e.target.value })}
                        />
                        <Input
                          placeholder="role (optional)"
                          value={m.rolePrompt}
                          onChange={(e) => patchTeamMember(index, { rolePrompt: e.target.value })}
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setTeamDraft((p) => ({ ...p, roster: p.roster.filter((_, i) => i !== index) }))
                          }
                          className="rounded-lg p-1 text-text-muted hover:bg-surface-2 hover:text-red-500"
                          aria-label="Remove member"
                        >
                          <span className="material-symbols-outlined text-[18px]">close</span>
                        </button>
                      </div>
                    ))}
                    <div className="flex items-center gap-2 pt-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        icon="add"
                        onClick={() =>
                          setTeamDraft((p) => ({
                            ...p,
                            roster: [...p.roster, { name: "", provider: "", model: "", rolePrompt: "" }],
                          }))
                        }
                      >
                        member
                      </Button>
                      <span className="ml-auto flex items-center gap-2">
                        <Button variant="ghost" size="sm" onClick={() => { setTeamEditorOpen(false); setTeamDraft(null); setTeamError(""); }}>
                          cancel
                        </Button>
                        <Button size="sm" onClick={saveTeam} loading={teamSaving} disabled={teamSaving}>
                          save team
                        </Button>
                      </span>
                    </div>
                    <p className="text-[11px] text-text-muted">
                      Members are ACP agents; name becomes the @mention. Lead receives messages without a mention.
                    </p>
                  </div>
                )}
                {dialogue.historyDropped > 0 && (
                  <div className="rounded-[10px] border border-border-subtle bg-surface-2 px-3 py-2 text-xs text-text-muted">
                    Earlier messages were trimmed by the history limit. Showing the latest {dialogue.messageCount}.
                  </div>
                )}
                {providerInfo?.installed === false && (
                  <div className="rounded-[10px] border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs text-yellow-700 dark:text-yellow-400">
                    This agent is not installed on this machine. The dialogue is readable, but resuming it here needs the agent.
                  </div>
                )}
                {providerInfo && !providerInfo.registered && (
                  <div className="rounded-[10px] border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs text-yellow-700 dark:text-yellow-400">
                    Provider “{dialogue.provider}” is not registered on this machine.
                  </div>
                )}
              </div>

              <div
                ref={messagesRef}
                className="custom-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
              >
                {renderedMessages.length ? (
                  renderedMessages.map((message, index) => (
                    <MessageBubble key={`${message.role}-${index}`} message={message} />
                  ))
                ) : (
                  !pendingForDialogue && (
                    <div className="py-8 text-center text-sm text-text-muted">
                      No messages stored for this dialogue.
                    </div>
                  )
                )}
                {pendingForDialogue && streamingText && (
                  <MessageBubble message={{ role: "assistant", agent: streamAgent || null, text: streamingText }} />
                )}
                {teamStatus && pendingForDialogue && (
                  <div className="flex justify-start">
                    <div className="rounded-[10px] border border-border-subtle bg-surface-2/70 px-3 py-1.5 text-xs text-text-muted">
                      {teamStatus}
                    </div>
                  </div>
                )}
                {showWorking && (
                  <div className="flex justify-start">
                    <div className="max-w-[94%] rounded-[14px] rounded-bl-[4px] border border-border-subtle bg-surface-2 px-3.5 py-2.5 text-sm text-text-muted sm:max-w-[85%]">
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide opacity-70">
                        {streamAgent ? `@${streamAgent}` : "Agent"}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined animate-spin text-[16px]">
                          progress_activity
                        </span>
                        {teamStatus || "Working…"}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <form
                onSubmit={sendPrompt}
                className="border-t border-border-subtle p-3 sm:p-4"
              >
                {sendError && (
                  <div className="mb-2 rounded-[10px] border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                    {sendError}
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent?.isComposing) return;
                      event.preventDefault();
                      sendPrompt();
                    }}
                    rows={1}
                    disabled={!canSendPrompt || sending}
                    placeholder={canSendPrompt
                      ? (isTeamDialogue ? "Message the team — @name addresses a member…" : "Message the agent…")
                      : promptDisabledReason}
                    aria-label="Message the agent"
                    className={cn(
                      "custom-scrollbar min-h-[42px] max-h-40 flex-1 resize-none rounded-[10px] border border-transparent bg-surface-2 px-3 py-2.5 text-[16px] text-text-main placeholder-text-muted/70 transition-all duration-150 ease-out sm:text-sm",
                      "focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30",
                      "disabled:cursor-not-allowed disabled:opacity-50",
                    )}
                  />
                  <Button
                    type="submit"
                    size="md"
                    icon="send"
                    loading={sending}
                    disabled={!canSendPrompt || sending || !draft.trim()}
                    className="shrink-0"
                  >
                    Send
                  </Button>
                </div>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  {canSendPrompt
                    ? (isTeamDialogue
                        ? `Enter to send · @${(team.roster || []).map((m) => m.name).join(" @")} — no mention goes to ${team.lead ? `@${team.lead}` : "no one (set a lead)"}`
                        : "Enter to send · Shift+Enter for a new line")
                    : promptDisabledReason}
                </p>
              </form>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
