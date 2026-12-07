import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { agentSkillReceipt, applyAgentSkill } from "../../open-sse/executors/lib/acpCommon.js";
import { matchesSkillActivation, SKILLS } from "../../src/shared/constants/skills.js";

describe("ACP skill prompt composition", () => {
  it("adds the named skill, instructions, and mandatory visible receipt", () => {
    const prompt = applyAgentSkill("[User]\nOptimize this repository.", {
      id: "aae",
      name: "Agentic Algorithm Engineering",
      content: "Follow the Algorithm Engineering cycle.",
    });

    expect(prompt).toContain("[AcpAgenter skill: aae — Agentic Algorithm Engineering]");
    expect(prompt).toContain("Using skill: aae (Agentic Algorithm Engineering).");
    expect(prompt).toContain("Follow the Algorithm Engineering cycle.");
    expect(prompt.endsWith("[User]\nOptimize this repository.")).toBe(true);
  });

  it("leaves ordinary requests unchanged when no skill is selected", () => {
    expect(applyAgentSkill("Explain this function.", null)).toBe("Explain this function.");
  });

  it("formats the exact receipt that ACP prepends to the visible response", () => {
    expect(agentSkillReceipt({ id: "aae", name: "Agentic Algorithm Engineering" })).toBe(
      "Using skill: aae (Agentic Algorithm Engineering).\n\n"
    );
    expect(agentSkillReceipt(null)).toBe("");
  });

  it("uses the selected skill id for the design workflow receipt too", () => {
    expect(agentSkillReceipt({ id: "designmd", name: "Дизайн-система проекта (DESIGN.md)" })).toBe(
      "Using skill: designmd (Дизайн-система проекта (DESIGN.md)).\n\n"
    );
  });

  it("recognizes explicit English, Russian, and short-name invocations", () => {
    const designSkill = SKILLS.find((skill) => skill.id === "designmd");
    expect(matchesSkillActivation("$designmd implement this screen", designSkill)).toBe(true);
    expect(matchesSkillActivation("Используй скилл DESIGN.md для этого интерфейса", designSkill)).toBe(true);
    expect(matchesSkillActivation("используй скилл генерации изображений", SKILLS.find((skill) => skill.id === "acp-agenter-image"))).toBe(true);
    expect(matchesSkillActivation("Explain what DESIGN.md means", designSkill)).toBe(false);
  });

  it("ships the Five-Lens skill as a bundled SKILL.md", () => {
    const skill = SKILLS.find((entry) => entry.id === "adversarial-self-reasoning");
    expect(skill?.bundled).toBe(true);
    const file = fileURLToPath(new URL("../../skills/adversarial-self-reasoning/SKILL.md", import.meta.url));
    expect(fs.existsSync(file)).toBe(true);
  });

  it("recognizes Five-Lens invocation, but not a passing mention", () => {
    const skill = SKILLS.find((entry) => entry.id === "adversarial-self-reasoning");
    expect(matchesSkillActivation("$adversarial-self-reasoning check this claim", skill)).toBe(true);
    expect(matchesSkillActivation("используй скилл пять линз", skill)).toBe(true);
    expect(matchesSkillActivation("Explain the five lenses", skill)).toBe(false);
  });
});
