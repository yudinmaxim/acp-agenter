// Project memory taxonomy — the single source of truth for scopes, kinds and
// the shape of a decision card.
//
// The database keeps `kind` as free text (old rows and tests may use ad-hoc
// kinds), but every ingress — the dashboard API and the memory MCP server —
// validates against these lists so new categories cannot appear by accident.

export const MEMORY_SCOPE_PROJECT = "project";
export const MEMORY_SCOPE_THREAD = "thread";

export const MEMORY_SCOPES = Object.freeze([MEMORY_SCOPE_PROJECT, MEMORY_SCOPE_THREAD]);

// Durable project knowledge: survives sessions, shared by every provider.
export const PROJECT_MEMORY_KINDS = Object.freeze([
  "note",
  "fact",
  "decision",
  "gotcha",
  "todo",
  "structure",
]);

// `turn` is written only by the ACP harvest loop; `note` is allowed for
// session-scoped notes that should not outlive the session.
export const THREAD_MEMORY_KINDS = Object.freeze(["turn", "note"]);

export const ALL_MEMORY_KINDS = Object.freeze([
  ...new Set([...PROJECT_MEMORY_KINDS, ...THREAD_MEMORY_KINDS]),
]);

export const MEMORY_KIND_DESCRIPTIONS = Object.freeze({
  note: "Free-form note that outlives the conversation.",
  fact: "Verified fact about the project (paths, ports, commands, contracts).",
  decision: "A decision or a fork in the road: what was chosen, why, and what it costs.",
  gotcha: "A non-obvious pitfall: what breaks and how to avoid it.",
  todo: "Pending work that future sessions should pick up.",
  structure: "Map of the project: modules, directories and their responsibilities.",
  turn: "One harvested user/assistant exchange (internal, written by the ACP loop).",
});

export const DECISION_STATUSES = Object.freeze(["proposed", "accepted", "rejected", "superseded"]);

export function isMemoryScope(value) {
  return MEMORY_SCOPES.includes(value);
}

export function isProjectMemoryKind(value) {
  return PROJECT_MEMORY_KINDS.includes(value);
}

export function isThreadMemoryKind(value) {
  return THREAD_MEMORY_KINDS.includes(value);
}

export function isMemoryKind(value) {
  return ALL_MEMORY_KINDS.includes(value);
}

export function isAllowedKindForScope(scope, kind) {
  if (scope === MEMORY_SCOPE_PROJECT) return isProjectMemoryKind(kind);
  if (scope === MEMORY_SCOPE_THREAD) return isThreadMemoryKind(kind);
  return false;
}

// Content stays Markdown so FTS and the prompt digest keep working on plain
// text; the structured fields ride alongside in projectMemory.meta.
export function buildDecisionContent({ content, context, chosen, rationale, consequences } = {}) {
  const parts = [];
  if (content && content.trim()) parts.push(content.trim());
  if (context && context.trim()) parts.push(`Context: ${context.trim()}`);
  if (chosen && chosen.trim()) parts.push(`Chosen: ${chosen.trim()}`);
  if (rationale && rationale.trim()) parts.push(`Why: ${rationale.trim()}`);
  if (consequences && consequences.trim()) parts.push(`Consequences: ${consequences.trim()}`);
  return parts.join("\n\n");
}
