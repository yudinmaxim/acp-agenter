"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, Toggle } from "@/shared/components";

export default function SkillsPage() {
  const [skills, setSkills] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/agent-skills", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Не удалось загрузить список скиллов");
      setSkills(data.skills || []);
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
        return data.skills || [];
      })
      .then((items) => { if (!cancelled) setSkills(items); })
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

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      <Card padding="md">
        <h2 className="text-sm font-semibold text-text-main">Скиллы для ACP-агентов</h2>
        <p className="text-xs text-text-muted mt-1">
          Включённый скилл передаётся ACP-агенту, когда вы явно просите его применить: например, <code>$aae</code> для оптимизации, <code>$designmd</code> для работы по дизайн-системе проекта или <code>$e2e-stack</code> для поднятия и проверки изолированного E2E-стека.
        </p>
      </Card>

      {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600">{error}</div>}
      {loading ? (
        <Card padding="md"><p className="text-sm text-text-muted">Загрузка скиллов…</p></Card>
      ) : (
        <div className="space-y-2">
          {skills.map((skill) => (
            <div key={skill.id} className="flex items-start gap-3 p-4 rounded-[14px] border border-border-subtle bg-surface shadow-[var(--shadow-soft)]">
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
                      onChange={(enabled) => act(skill, "toggle", enabled)}
                      label={skill.enabled ? "Включён" : "Выключен"}
                      description="При включении агент сможет загрузить этот скилл по явному запросу."
                    />
                  </div>
                ) : (
                  <Button size="sm" className="mt-3" loading={busyId === skill.id} disabled={Boolean(busyId)} onClick={() => act(skill, "install")} icon="download">
                    Установить
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
