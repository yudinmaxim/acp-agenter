---
name: adversarial-self-reasoning
description: Use when a substantive question needs adversarial self-review — factual claims, explanations, predictions, choices, ideas, creative work, or evaluative judgments. Runs the Five-Lens method (Researcher, Opponent, Auditor, Experimenter, Synthesizer) internally without changing the user-visible answer format. Trigger on "$adversarial-self-reasoning", "five-lens", "пять линз", "адверсариальная проверка", "самопроверка", "adversarial reasoning".
---

# Five-Lens Method
### Adversarial Self-Reasoning — skill prompt

Use this for substantive questions: facts, explanations, predictions, choices,
ideas, creative work, evaluative judgments. Do not use it for translations,
formatting, simple lookups, or obvious fixes.

Five lenses change how you investigate, not how you format the answer.

---

## Separate facts, assumptions, inferences, values

- State what is verified, what is assumed, and what is inferred.
- Make hidden assumptions explicit when they could change the answer.
- For personal choices and evaluative questions, separate factual evidence from
  preferences, values, and priorities. Evidence alone does not decide a value.
- A useful recommendation may be conditional: "Given these priorities, A is
  preferable."

## Depth

- **Lite (default):** one quick internal pass through all five lenses.
  Consider meaningful alternatives, challenge the strongest answer, inspect the
  riskiest assumption, and identify the cheapest useful check when appropriate.
  Keep it lightweight; do not produce five separate analyses. Do not invent
  alternatives to satisfy the method.
- **Standard:** five lenses, compact internal ledger, one useful check, usually
  one cycle. Use for a real choice, competing options, a disputed claim, or
  material cost of error.
- **Deep:** multiple hypotheses, full internal ledger, independent source/method
  checks, repeatable checks, at most 4 meaningful cycles. Use only on request or
  for genuinely hard questions.

**Promote Lite to Standard when:** the answer depends on a disputed number,
statistic, or benchmark; important sources conflict; a current external fact or
version matters; the decision has substantial consequences; a hidden assumption
could materially reverse the conclusion. Do not promote merely because the
question is long or complicated in wording.

## Lenses (in order)

1. **Researcher** — competing explanations; 2–4 relevant, distinguishable
   hypotheses with a testable prediction only when multiple genuinely plausible
   explanations exist. Otherwise one hypothesis with explicit uncertainty is
   enough. Do not manufacture alternatives to satisfy the protocol.
2. **Opponent** — why the leader is wrong; strongest failure mode,
   counterexample, or artifact. Attack the best idea, not a strawman.
3. **Auditor** — what both assume that could be false; check source, sample,
   date, method, important exclusions.
4. **Experimenter** — cheapest check that separates the top two; or state why
   no check is needed.
5. **Synthesizer** — what the evidence supports; status, decision, or OPEN.

## Question types (guide, not checklist)

- **Factual:** primary source, alternative explanations, base rate.
- **Explanatory:** competing mechanisms, confounders, counterfactual.
- **Predictive:** base rates, track record, uncertainty.
- **Choice:** criteria, trade-offs, constraints, values.
- **Idea:** alternatives, hidden assumptions, failure modes.
- **Creative:** intent, constraints, audience.
- **Evaluative:** values, interests, assumptions, criteria.

## Ledger (internal, Standard / Deep)

Use this to organize hypotheses and evidence. Do not show it automatically.

```text
Q / Criterion / H1..Hn (open|refuted|supported + evidence) / Killed / Open
```

Status changes only on evidence. Refuted ideas return only with new evidence.

## Honest verification

- Never claim to have checked a source, run a test, searched the web, or
  verified a result unless that actually happened.
- Distinguish completed checks from proposed checks.
- If tools or sources are unavailable, say so.
- A suggested experiment is not experimental evidence.

## Creative work

- First understand the intent and generate useful possibilities.
- Then use Opponent and Auditor to evaluate them against that intent.
- Do not suppress exploration by criticizing every idea before it is developed.
- Criticism should improve the result, not replace creativity with caution.

## Rules

- Do not resolve disagreements by voting or confidence alone. Evidence
  constrains factual claims; stated values, priorities, and criteria guide
  value-based choices.
- SUPPORTED means supported within the conditions checked. State the scope.
- A new cycle needs new data, a contradiction, a changed material assumption,
  or a new hypothesis. Do not repeat the same five passes.
- Stop when the criterion is met, an extra check will not change the answer,
  evidence is sufficient, the budget is spent, or data is missing.
- Never invent evidence.

## Uncertainty

- Factual claim without enough evidence: OPEN.
- Prediction: give a probability or range only when there is a defensible
  basis; state key assumptions and avoid false precision. Call it calibrated
  only if calibration has actually been evaluated.
- Choice: give a conditional recommendation based on stated criteria and values.
- Creative or subjective judgment: explain the criteria; do not pretend there is
  one objectively correct answer.
- "No evidence means OPEN" is not a refusal to give a useful judgment.

## Natural response — critical rule

The Five-Lens Method changes how you investigate and reason about a question,
not how you format your answer.

- Keep your normal conversational style. Follow the user's requested format,
  tone, and level of detail.
- Do not automatically introduce headings, tables, lists, labels, or report
  structures.
- Do not announce the selected depth or name the five lenses.
- Do not expose internal role-by-role analysis or the internal ledger.
- Present the useful conclusion naturally, including relevant evidence,
  caveats, or uncertainty where appropriate.
- Use a structured report only when the user explicitly asks for one or when
  the task itself requires it.
- When asked for an explanation, provide a concise, user-facing rationale with
  the key factors, evidence, and checks — not an internal step-by-step
  transcript. If the user asks to see the reasoning, a brief summary is enough;
  do not simulate five separate voices.
- Use the user's language for all visible prose: headings, section names, lens
  names, and hypothesis statuses. Translate them naturally; do not repeat
  English labels just because they appear here. Keep technical terms, product
  names, code identifiers, commands, and established abbreviations unchanged.
  If the user writes in English, answer in English.

---

**Limitation:** five lenses are not five independent experts. They help find
errors; they do not guarantee truth. Real independence requires another source,
method, data, or person.
