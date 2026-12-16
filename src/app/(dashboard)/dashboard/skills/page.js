"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, Toggle } from "@/shared/components";

function SkillRow({ skill, busyId, onAction }) {
  return (
    <div className="flex items-start gap-3 p-4 rounded-[14px] border border-border-subtle bg-surface shadow-[var(--shadow-soft)]">
      <div className="size-9 rounded-lg flex items-center justify-center shrink-0 bg-primary/10 text-primary">
        <span className="material-symbols-outlined text-[18px]">{skill.icon}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <h3 className="font-semibold text-sm text-text-main">{skill.name}</h3>
          <Badge variant={skill.installed ? "success" : "default"} size="sm">{skill.installed ? "УСТАНОВЛЕН" : "ДОСТУПЕН"}</Badge>
          {skill.bundled && <Badge variant="primary" size="sm">В КОМПЛЕКТЕ</Badge>}
        </div>
        <p className="text-xs text-text-muted mt-1">{skill.description}</p>
        {skill.installed ? (
          <div className="mt-3">
            <Toggle
              size="sm"
              checked={skill.enabled}
              disabled={busyId === skill.id}
              onChange={(enabled) => onAction(skill, "toggle", enabled)}
              label={skill.enabled ? "Включён" : "Выключен"}
              description="При включении агент сможет загрузить этот скилл по явному запросу."
            />
          </div>
        ) : (
          <Button size="sm" className="mt-3" loading={busyId === skill.id} disabled={Boolean(busyId)} onClick={() => onAction(skill, "install")} icon="download">
            Установить
          </Button>
        )}
      </div>
    </div>
  );
}

function BundleCard({ bundle, skills, busy, notice, onInstall, onAction, busyId }) {
  return (
    <Card padding="md" className="space-y-4">
      <div className="flex items-start gap-3">
        <div className="size-10 rounded-lg flex items-center justify-center shrink-0 bg-primary/10 text-primary">
          <span className="material-symbols-outlined text-[20px]">inventory_2</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-text-main">{bundle.name}</h2>
            <Badge variant="info" size="sm">{bundle.ref}</Badge>
            <Badge variant="primary" size="sm">{bundle.compatibility}</Badge>
            <Badge variant={bundle.installed ? "success" : "default"} size="sm">
              {bundle.installedCount}/{bundle.total} установлено
            </Badge>
          </div>
          <p className="text-xs text-text-muted mt-1">{bundle.description}</p>
          <ul className="text-xs text-text-muted mt-2 space-y-1 list-disc pl-4">
            {bundle.requirements.map((requirement) => <li key={requirement}>{requirement}</li>)}
          </ul>
          <div className="flex items-center gap-3 flex-wrap mt-3">
            <Button
              size="sm"
              loading={busy}
              disabled={busy || bundle.installed}
              onClick={onInstall}
              icon="download"
            >
              {bundle.installed ? "Пакет установлен" : "Установить весь пакет"}
            </Button>
            <a
              href={bundle.repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-primary hover:underline"
            >
              Источник: {bundle.repoUrl.replace(/^https?:\/\//, "")} @ {bundle.ref}
            </a>
          </div>
          {notice && <p className="text-xs text-text-muted mt-2" role="status">{notice}</p>}
        </div>
      </div>
      <div className="space-y-2">
        {skills.map((skill) => (
          <SkillRow key={skill.id} skill={skill} busyId={busyId} onAction={onAction} />
        ))}
      </div>
    </Card>
  );
}

export default function SkillsPage() {
  const [skills, setSkills] = useState([]);
  const [bundles, setBundles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [bundleBusyId, setBundleBusyId] = useState("");
  const [bundleNotices, setBundleNotices] = useState({});
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/agent-skills", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Не удалось загрузить список скиллов");
      setSkills(data.skills || []);
      setBundles(data.bundles || []);
      setError("");
    } catch (err) {
      setError(err.message || "Не удалось загрузить список скиллов");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/agent-skills", { cache: "no-store" })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Не удалось загрузить список скиллов");
        return data;
      })
      .then((data) => {
        if (cancelled) return;
        setSkills(data.skills || []);
        setBundles(data.bundles || []);
      })
      .catch((err) => { if (!cancelled) setError(err.message || "Не удалось загрузить список скиллов"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const act = async (skill, action, enabled) => {
    setBusyId(skill.id);
    setError("");
    try {
      const response = await fetch("/api/agent-skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: skill.id, action, enabled }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Не удалось выполнить действие");
      await refresh();
    } catch (err) {
      setError(err.message || "Не удалось выполнить действие");
    } finally {
      setBusyId("");
    }
  };

  const installBundle = async (bundle) => {
    setBundleBusyId(bundle.id);
    setBundleNotices((prev) => ({ ...prev, [bundle.id]: "" }));
    setError("");
    try {
      const response = await fetch("/api/agent-skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "install-bundle", bundle: bundle.id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Не удалось установить пакет");
      const failed = data.failed || [];
      const notice = failed.length
        ? `Установлено ${data.installed?.length || 0} из ${bundle.total}. Не удалось: ${failed.map((entry) => `${entry.id} — ${entry.error}`).join("; ")}`
        : `Установлено ${data.installed?.length || 0} из ${bundle.total}.`;
      setBundleNotices((prev) => ({ ...prev, [bundle.id]: notice }));
      await refresh();
    } catch (err) {
      setBundleNotices((prev) => ({ ...prev, [bundle.id]: err.message || "Не удалось установить пакет" }));
    } finally {
      setBundleBusyId("");
    }
  };

  const bundleIds = new Set(bundles.map((bundle) => bundle.id));
  const groupedSkills = skills.filter((skill) => skill.bundle && bundleIds.has(skill.bundle));
  const plainSkills = skills.filter((skill) => !skill.bundle);

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      <Card padding="md">
        <h2 className="text-sm font-semibold text-text-main">Скиллы для ACP-агентов</h2>
        <p className="text-xs text-text-muted mt-1">
          Включённый скилл передаётся ACP-агенту, когда вы явно просите его применить: например, <code>$aae</code> для оптимизации, <code>$designmd</code> для работы по дизайн-системе проекта или <code>$host-console</code> для команд хоста (Docker, E2E, тесты). <code>host-console</code> при этом всегда подключается как скилл по умолчанию вместе с любым выбранным скиллом.
        </p>
      </Card>

      {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600">{error}</div>}
      {loading ? (
        <Card padding="md"><p className="text-sm text-text-muted">Загрузка скиллов…</p></Card>
      ) : (
        <div className="space-y-2">
          {plainSkills.map((skill) => (
            <SkillRow key={skill.id} skill={skill} busyId={busyId} onAction={act} />
          ))}
        </div>
      )}

      {!loading && bundles.map((bundle) => (
        <BundleCard
          key={bundle.id}
          bundle={bundle}
          skills={groupedSkills.filter((skill) => skill.bundle === bundle.id)}
          busy={bundleBusyId === bundle.id}
          notice={bundleNotices[bundle.id]}
          onInstall={() => installBundle(bundle)}
          onAction={act}
          busyId={busyId}
        />
      ))}
    </div>
  );
}
