"use client";

/**
 * AcpAgentCard — the setup surface an ACP agent never had.
 *
 * An ACP provider has no account row: it is a local process holding its own
 * credentials, so the providers page used to show nothing but a proxy-pool
 * picker. That left the two things an operator actually wants — which models to
 * publish, and how the agent should behave — with nowhere to live.
 *
 * Everything shown here is read from the agent itself (see acpCatalog.js): the
 * model list and the knobs are whatever the running CLI advertises in its ACP
 * `session/new`. The user picks which models to publish; the executor pins the
 * chosen options on every new session.
 */

import { useCallback, useEffect, useState } from "react";
import PropTypes from "prop-types";
import { Card, Badge, Button, Toggle } from "@/shared/components";
import { getProviderAlias } from "@/shared/constants/providers";
import AcpStatusBadge from "../components/AcpStatusBadge";

const OPTIONS_TO_SHOW = ["mode", "collaboration_mode", "thought_level", "reasoning_effort", "effort"];

const OPTION_LABELS = {
  mode: "Access Mode",
  collaboration_mode: "Collaboration Mode",
  thought_level: "Reasoning Level",
};

const OPTION_HINTS = {
  mode: "How much the agent may touch on this machine.",
  collaboration_mode: "Whether it plans before acting.",
  thought_level: "Reasoning effort spent per turn.",
};

export default function AcpAgentCard({ providerId }) {
  const [installed, setInstalled] = useState(null);
  const [enabled, setEnabled] = useState(true);
  const [catalog, setCatalog] = useState(null);
  const [agentSkills, setAgentSkills] = useState(null);
  const [skillFilter, setSkillFilter] = useState("");
  const [skillsSaving, setSkillsSaving] = useState(false);
  const [expandedSkill, setExpandedSkill] = useState(null);
  const [skillExplain, setSkillExplain] = useState({}); // key -> { loading, error, results }
  const [enabledModels, setEnabledModels] = useState(null);
  const [defaultModel, setDefaultModel] = useState(null);
  const [modelNames, setModelNames] = useState({});
  const [providerDisabledModels, setProviderDisabledModels] = useState([]);
  const [defaults, setDefaults] = useState({});
  const [proxyUrl, setProxyUrl] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setInstalled(Boolean(data.installed));
      setEnabled(data.enabled !== false);
       const disabled = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(getProviderAlias(providerId))}`).then((r) => r.ok ? r.json() : { ids: [] });
       setProviderDisabledModels(disabled.ids || []);
      setCatalog(data.catalog || null);
      setEnabledModels(Array.isArray(data.enabledModels) ? data.enabledModels : null);
      setDefaultModel(data.defaultModel || null);
      setModelNames(data.modelNames || {});
      setDefaults(data.defaults || {});
      setProxyUrl(data.proxyUrl || "");
    } catch {
      /* keep whatever is on screen */
    }
  }, [providerId]);

  useEffect(() => {
    Promise.resolve().then(load);
  }, [load]);

  const isCodex = providerId === "codex-acp";

  const loadSkills = useCallback(async () => {
    try {
      const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}/skills`, { cache: "no-store" });
      if (!res.ok) {
        setAgentSkills(null);
        return;
      }
      setAgentSkills(await res.json());
    } catch {
      /* skills section stays hidden */
    }
  }, [providerId]);

  useEffect(() => {
    Promise.resolve().then(loadSkills);
  }, [loadSkills]);

  const saveSkill = useCallback(
    async (body) => {
      setSkillsSaving(true);
      setError(null);
      try {
        const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}/skills`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          setError(data?.error || `Could not update skills (HTTP ${res.status})`);
          return;
        }
        await loadSkills();
      } finally {
        setSkillsSaving(false);
      }
    },
    [providerId, loadSkills],
  );

  const explainSkill = useCallback(async (skill) => {
    const key = skill.path || skill.name;
    setSkillExplain((prev) => ({ ...prev, [key]: { loading: true, error: null, results: prev[key]?.results || [] } }));
    try {
      const params = new URLSearchParams({ name: skill.name || "", description: skill.description || "" });
      const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}/skills/describe?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setSkillExplain((prev) => ({ ...prev, [key]: { loading: false, error: data?.error || `HTTP ${res.status}`, results: [] } }));
        return;
      }
      setSkillExplain((prev) => ({ ...prev, [key]: { loading: false, error: null, results: Array.isArray(data?.results) ? data.results : [] } }));
    } catch (e) {
      setSkillExplain((prev) => ({ ...prev, [key]: { loading: false, error: e.message || "Lookup failed", results: [] } }));
    }
  }, [providerId]);

  const sync = useCallback(async () => {
    setSyncing(true);
    setError(null);
    try {
      const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}/catalog?sync=1`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error || `Could not read the agent catalog (HTTP ${res.status})`);
        return;
      }
      setCatalog(data);
      setInstalled(true);
      // First sync with nothing chosen yet: publish everything the agent offers,
      // which is what a client expects from a provider that just appeared.
      setEnabledModels((prev) => prev ?? (data.models || []).map((m) => m.id));
    } finally {
      setSyncing(false);
    }
  }, [providerId]);

  const save = useCallback(
    async (patch) => {
      setSaving(true);
      setError(null);
      try {
        const res = await fetch(`/api/acp-agents/${encodeURIComponent(providerId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          setError(data?.error || `Could not save (HTTP ${res.status})`);
          return false;
        }
        setEnabledModels(Array.isArray(data.enabledModels) ? data.enabledModels : null);
        setEnabled(data.enabled !== false);
        setDefaultModel(data.defaultModel || null);
       setModelNames(data.modelNames || {});
       setDefaults(data.defaults || {});
        setSavedFlash(true);
        setTimeout(() => setSavedFlash(false), 1500);
        return true;
      } finally {
        setSaving(false);
      }
    },
    [providerId],
  );

  const toggleModel = (id) => {
    const current = enabledModels ?? (catalog?.models || []).map((m) => m.id);
    const next = current.includes(id) ? current.filter((m) => m !== id) : [...current, id];
    setEnabledModels(next);
    save({ enabledModels: next });
  };

  const chooseDefaultModel = (value) => {
    setDefaultModel(value || null);
    save({ defaultModel: value || null });
  };

  const setModelName = (id, value) => {
    const next = { ...modelNames };
    if (value.trim()) next[id] = value.trim();
    else delete next[id];
    setModelNames(next);
    save({ modelNames: next });
  };

  const setDefault = (configId, value) => {
    const next = { ...defaults };
    if (!value) delete next[configId];
    else next[configId] = value;
    setDefaults(next);
    save({ defaults: next });
  };

  const models = (catalog?.models || []).filter((model) => !providerDisabledModels.includes(model.id));
  // Match on the category, not the id: Codex reports reasoning as
  // { id: "reasoning_effort", category: "thought_level" }, so an id-only
  // filter drops the one option most operators want to change.
  const options = (catalog?.options || []).filter((o) => OPTIONS_TO_SHOW.includes(o.category || o.id));
  const selected = enabledModels ?? models.map((m) => m.id);

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-green-500/10 text-green-500">
          <span className="material-symbols-outlined text-[20px]">smart_toy</span>
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium">ACP Agent</p>
          <p className="text-xs text-text-muted">
            This agent runs as a local process and brings its own credentials — there is nothing to add
            here. Sync to read the models it actually offers, then choose which to publish.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <AcpStatusBadge providerId={providerId} />
          {savedFlash && <Badge variant="success" size="sm">Saved</Badge>}
        </div>
      </div>

      {error && (
        <p className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </p>
      )}

      <div className="mb-4 rounded-lg border border-surface-3 p-3">
        <Toggle
          label="Enable this agent in ACP"
          description="When off, the agent is hidden from ACP clients and cannot receive ACP sessions. This does not change its general AcpAgenter provider status."
          checked={enabled}
          disabled={saving || !installed}
          onChange={(value) => {
            setEnabled(value);
            save({ enabled: value });
          }}
        />
      </div>

      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-text-main">Models shared through ACP</p>
        <Button size="sm" variant="secondary" icon="sync" onClick={sync} disabled={syncing || !installed}>
          {syncing ? "Syncing…" : "Sync from agent"}
        </Button>
      </div>

      {!catalog ? (
        <p className="mt-2 text-xs text-text-muted">
          {installed
            ? "No catalog cached yet — sync to read the models this agent offers."
            : "The agent CLI was not found on this machine."}
        </p>
      ) : (
        <>
          <p className="mt-1 text-xs text-text-muted">
            Published models appear in <code className="font-mono">/v1/models</code> as{" "}
            <code className="font-mono">{`${providerId}/<model>`}</code> and can be picked by any client.
            {catalog.fetchedAt && (
              <> Synced {new Date(catalog.fetchedAt).toLocaleString()}.</>
            )}
          </p>

          <label className="mt-3 block text-sm font-medium">Default model
             <select value={defaultModel || ""} onChange={(e) => chooseDefaultModel(e.target.value)} disabled={saving} className="mt-1 w-full rounded border border-border bg-transparent px-2 py-2 text-sm">
               <option value="">Agent default</option>
               {models.map((model) => <option key={model.id} value={model.id}>{modelNames[model.id] || model.name || model.id}</option>)}
             </select>
           </label>

           <div className="mt-3 flex flex-col gap-1.5">
            {models.map((model) => {
              const on = selected.includes(model.id);
              return (
                <label
                  key={model.id}
                  className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 cursor-pointer hover:bg-sidebar/50"
                >
                  <button type="button" onClick={() => toggleModel(model.id)} disabled={saving} className={`rounded px-2 py-1 text-xs font-medium ${on ? "bg-success/15 text-success" : "bg-bg-subtle text-text-muted"}`}>
                    {on ? "Вкл" : "Выкл"}
                  </button>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-medium truncate">{modelNames[model.id] || model.name || model.id}</span>
                    {model.description && (
                      <span className="block text-xs text-text-muted truncate">{model.description}</span>
                    )}
                  </span>
                  <input value={modelNames[model.id] || ""} placeholder="Display name" onChange={(e) => setModelName(model.id, e.target.value)} disabled={saving} className="w-36 rounded border border-border bg-transparent px-2 py-1 text-xs" />
                   <code className="text-xs text-text-muted font-mono">{model.id}</code>
                  {model.current && <Badge variant="success" size="sm">agent default</Badge>}
                </label>
              );
            })}
            {!models.length && <p className="text-xs text-text-muted">The agent reported no models.</p>}
          </div>

          {options.length > 0 && (
            <>
              <p className="mt-5 mb-1 text-sm font-medium text-text-main">How the agent works</p>
              <p className="text-xs text-text-muted">
                Applied to every new session this agent starts.
              </p>
              <div className="mt-2 flex flex-col gap-3">
                {options.map((option) => {
                  const key = option.category || option.id;
                  return (
                  <div key={option.id}>
                    <label className="text-sm font-medium text-text-main">{OPTION_LABELS[key] || option.name}</label>
                    <select
                      value={defaults[option.id] || ""}
                      onChange={(e) => setDefault(option.id, e.target.value)}
                      disabled={saving}
                      className="mt-1 w-full py-2 px-3 text-sm text-text-main bg-white dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-md focus:ring-1 focus:ring-primary/30 focus:border-primary/50 transition-all disabled:opacity-50"
                    >
                      <option value="">Agent default ({option.currentValue || "unknown"})</option>
                      {option.options.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.name || o.value}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-text-muted">
                      {OPTION_HINTS[key] || option.description || ""}
                    </p>
                  </div>
                  );
                })}
              </div>
            </>
          )}
        {/* Per-agent network path: empty means direct (VPN egress in VPN deployments). */}
        <div className="mt-5 rounded-lg border border-surface-3 p-3">
          <p className="text-sm font-medium text-text-main">Network proxy</p>
          <p className="mt-1 text-xs text-text-muted">
            Leave empty to connect directly. Set an http(s) CONNECT proxy URL to route this agent
            through it — for example the host proxy at <code>http://koda-proxy:8888</code>.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <input
              value={proxyUrl}
              onChange={(event) => setProxyUrl(event.target.value)}
              onBlur={() => save({ proxyUrl: proxyUrl.trim() || null })}
              onKeyDown={(event) => { if (event.key === "Enter") save({ proxyUrl: proxyUrl.trim() || null }); }}
              placeholder="Direct (no proxy)"
              disabled={saving}
              className="min-w-0 flex-1 rounded border border-border bg-transparent px-2 py-1 text-xs"
            />
            <button
              type="button"
              onClick={() => save({ proxyUrl: proxyUrl.trim() || null })}
              disabled={saving}
              className="rounded border border-border px-2 py-1 text-xs text-text-primary hover:bg-surface-hover disabled:opacity-50"
            >
              Apply
            </button>
          </div>
        </div>

        </>
      )}

      {agentSkills && (
        <div className="mt-5 rounded-lg border border-surface-3 p-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-text-main">
              {isCodex ? "Codex skills" : `${providerId} skills`}
            </p>
            <span className="text-xs text-text-muted">
              {agentSkills.skills.filter((s) => s.enabled).length}/{agentSkills.skills.length} enabled
            </span>
          </div>
          <p className="mt-1 text-xs text-text-muted">
            Skills the agent loads into sessions — the catalog itself costs context tokens on each
            request. Disabled skills stay on disk; the agent skips them via its own config.
            {agentSkills.readonly && " This agent has no per-skill toggle — list is read-only."}
          </p>
          {agentSkills.note && <p className="mt-1 text-xs text-yellow-500">{agentSkills.note}</p>}
          {agentSkills.parseError && (
            <p className="mt-1 text-xs text-red-500">
              Config file exists but is not plain JSON — toggles are disabled until it parses.
            </p>
          )}

          {isCodex && (
            <div className="mt-2 flex flex-col gap-3">
              <Toggle
                label="Include skills catalog in model context"
                description="skills.include_instructions — off hides the whole list from the model (skills stay invocable by name)."
                checked={agentSkills.settings?.includeInstructions !== false}
                disabled={skillsSaving}
                onChange={(value) => saveSkill({ setting: { key: "include_instructions", value } })}
              />
              <div>
                <label className="text-sm font-medium text-text-main">Reasoning Level</label>
                <select
                  value={agentSkills.settings?.modelReasoningEffort || ""}
                  onChange={(e) => saveSkill({ setting: { key: "model_reasoning_effort", value: e.target.value || null } })}
                  disabled={skillsSaving}
                  className="mt-1 w-full py-2 px-3 text-sm text-text-main bg-white dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-md focus:ring-1 focus:ring-primary/30 focus:border-primary/50 transition-all disabled:opacity-50"
                >
                  <option value="">Default (not set)</option>
                  <option value="none">none</option>
                  <option value="minimal">minimal</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                </select>
                <p className="mt-1 text-xs text-text-muted">
                  <code className="font-mono">model_reasoning_effort</code> in <code className="font-mono">~/.codex/config.toml</code>. Applies to new Codex sessions.
                </p>
              </div>
            </div>
          )}

          {isCodex && agentSkills.plugins?.length > 0 && (
            <div className="mt-3">
              <p className="text-xs font-medium text-text-muted">Plugins</p>
              <div className="mt-1 flex flex-col gap-1">
                {agentSkills.plugins.map((plugin) => (
                  <div key={plugin.id} className="flex items-center gap-3 rounded border border-border px-2 py-1.5">
                    <button
                      type="button"
                      disabled={skillsSaving}
                      onClick={() => saveSkill({ plugin: { id: plugin.id, enabled: !plugin.enabled } })}
                      className={`rounded px-2 py-0.5 text-xs font-medium ${plugin.enabled ? "bg-success/15 text-success" : "bg-bg-subtle text-text-muted"}`}
                    >
                      {plugin.enabled ? "Вкл" : "Выкл"}
                    </button>
                    <span className="flex-1 min-w-0 text-xs truncate">{plugin.name}</span>
                    <span className="text-xs text-text-muted">{plugin.skillCount} skills</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {agentSkills.sources?.length > 0 && (
            <div className="mt-3">
              <p className="text-xs font-medium text-text-muted">Imported skill sources</p>
              <div className="mt-1 flex flex-col gap-1">
                {agentSkills.sources.map((src) => (
                  <div key={src.key} className="flex items-center gap-3 rounded border border-border px-2 py-1.5">
                    <button
                      type="button"
                      disabled={skillsSaving}
                      onClick={() => saveSkill({ source: { key: src.key, enabled: !src.enabled } })}
                      className={`rounded px-2 py-0.5 text-xs font-medium ${src.enabled ? "bg-success/15 text-success" : "bg-bg-subtle text-text-muted"}`}
                    >
                      {src.enabled ? "Вкл" : "Выкл"}
                    </button>
                    <span className="flex-1 min-w-0 text-xs truncate">{src.label}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <input
            value={skillFilter}
            onChange={(e) => setSkillFilter(e.target.value)}
            placeholder="Filter skills…"
            className="mt-3 w-full rounded border border-border bg-transparent px-2 py-1 text-xs"
          />
          <div className="mt-2 max-h-72 overflow-y-auto flex flex-col gap-1">
            {agentSkills.skills
              .filter((s) => {
                const q = skillFilter.trim().toLowerCase();
                if (!q) return true;
                return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || s.source.includes(q);
              })
              .map((skill) => (
                <div key={skill.path || skill.name} className="flex items-start gap-2 rounded border border-border px-2 py-1.5">
                  <input
                    type="checkbox"
                    checked={skill.enabled}
                    disabled={skillsSaving || agentSkills.readonly || agentSkills.parseError}
                    onChange={(e) =>
                      isCodex
                        ? saveSkill({ skill: { path: skill.path, enabled: e.target.checked } })
                        : saveSkill({ skill: { name: skill.name, enabled: e.target.checked } })
                    }
                    className="mt-1"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedSkill((cur) => (cur === (skill.path || skill.name) ? null : (skill.path || skill.name)))}
                        className={`text-left text-xs font-medium truncate ${skill.enabled ? "text-text-main" : "text-text-muted line-through"} hover:underline`}
                        title="Click to show description"
                      >
                        {skill.name}
                      </button>
                      <Badge variant={skill.source === "system" ? "default" : skill.source === "plugin" ? "info" : "success"} size="sm">
                        {skill.source}
                      </Badge>
                      {skill.disabledBy && (
                        <span className="text-xs text-text-muted">via {skill.disabledBy}</span>
                      )}
                    </div>
                    {skill.description ? (
                      <p className={`text-xs text-text-muted ${expandedSkill === (skill.path || skill.name) ? "whitespace-pre-wrap" : "line-clamp-2"}`}>
                        {skill.description}
                      </p>
                    ) : (
                      <p className="text-xs text-text-muted italic">No description in SKILL.md frontmatter.</p>
                    )}
                    {expandedSkill === (skill.path || skill.name) && (
                      <div className="mt-1 flex flex-col gap-1.5 text-[11px] text-text-muted">
                        <div className="flex flex-wrap items-center gap-2">
                          {skill.path && <code className="font-mono break-all">{skill.path}</code>}
                          <button
                            type="button"
                            onClick={() => explainSkill(skill)}
                            disabled={Boolean(skillExplain[skill.path || skill.name]?.loading)}
                            className="underline hover:text-text-main disabled:opacity-50"
                          >
                            {skillExplain[skill.path || skill.name]?.loading ? "Searching…" : "Explain (web lookup)"}
                          </button>
                          <a
                            href={`https://www.google.com/search?q=${encodeURIComponent(skill.name + " agent skill")}`}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-text-main"
                          >
                            Google
                          </a>
                          <a
                            href={`https://ya.ru/search/?text=${encodeURIComponent(skill.name + " agent skill")}`}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-text-main"
                          >
                            Yandex
                          </a>
                        </div>
                        {skillExplain[skill.path || skill.name]?.error && (
                          <p className="text-red-500">{skillExplain[skill.path || skill.name].error}</p>
                        )}
                        {(skillExplain[skill.path || skill.name]?.results || []).length > 0 && (
                          <div className="flex flex-col gap-1 rounded border border-border/60 bg-bg-subtle/40 p-2">
                            {skillExplain[skill.path || skill.name].results.map((r, i) => (
                              <div key={`${r.url}-${i}`} className="min-w-0">
                                <a href={r.url} target="_blank" rel="noreferrer" className="block truncate underline hover:text-text-main">
                                  {r.title || r.url}
                                </a>
                                {r.snippet && <p className="line-clamp-2">{r.snippet}</p>}
                              </div>
                            ))}
                          </div>
                        )}
                        {skillExplain[skill.path || skill.name] && !skillExplain[skill.path || skill.name].loading && !skillExplain[skill.path || skill.name].error && (skillExplain[skill.path || skill.name].results || []).length === 0 && (
                          <p>No web results parsed. Use Google/Yandex links.</p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            {agentSkills.skills.length === 0 && (
              <p className="text-xs text-text-muted">No skills found.</p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

AcpAgentCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
