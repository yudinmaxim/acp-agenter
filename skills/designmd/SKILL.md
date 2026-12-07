---
name: designmd
description: Use when asked to design, implement, review, or refine a product interface using the project's DESIGN.md visual identity and design tokens, or when explicitly invoked with $designmd.
---

# Work with a project's DESIGN.md

Use `DESIGN.md` as the project's persistent visual design source of truth. The file combines structured YAML design tokens with Markdown rationale. Tokens specify exact values; prose explains their intent and application. This skill teaches the workflow; the project's own `DESIGN.md` contains its actual design decisions.

## Before changing interface code

1. Look for `DESIGN.md` in the repository root and relevant subdirectories. Read the applicable file before editing UI. Also follow any `@path/to/file.ext` references from the directory containing that `DESIGN.md`.
2. Treat specified colors, typography, spacing, shapes, motion, component properties, and documented do's and don'ts as constraints. Reuse existing project tokens and components where possible.
3. Do not invent a replacement palette, font, component style, or token value when the design document is silent. Follow established project code for unspecified details and call out material gaps in your summary.
4. If multiple `DESIGN.md` files apply, use the closest one for local component details and the root one for shared brand rules. Note conflicts rather than silently merging incompatible values.
5. Follow the user's explicit visual request while explaining any conflict with the project design system. Do not rewrite `DESIGN.md` just to make a requested implementation appear compliant.

## When the project has no DESIGN.md

- For a UI implementation request, inspect the existing interface and shared styles first. Continue its established visual language; do not claim that the project has a DESIGN.md.
- If the user asks to establish or document a design system, create a root `DESIGN.md` using the format below. Derive decisions from existing code, supplied references, or user direction. Mark unknown design choices as open questions instead of presenting guesses as approved brand rules.
- Keep it focused on durable visual decisions: overview, colors, typography, layout and spacing, elevation, shapes, motion, voice and content, components, and do's and don'ts. Omit sections that do not apply.

## Format and token use

The Google `DESIGN.md` format supports YAML front matter and YAML code blocks within Markdown sections. Supported token groups include `colors`, `typography`, `rounded`, `spacing`, `motion`, and `components`; references use `{path.to.token}`. External references use inline code such as `@components/button.html` and resolve relative to the directory containing `DESIGN.md`. Consult the current [format specification](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md) when exact schema behavior matters; the format is alpha and may change.

Tokens are normative. Prefer an exact token over a prose interpretation when they conflict, and report the conflict. Preserve rationale prose when editing tokens. Keep referenced files within the design document's directory tree.

## Validation

- Check that referenced tokens exist, values are consistently used, relevant sections are in the documented order, and component styles match the specified design.
- If `@google/design.md` is already available in the project or environment, use its `lint` command on the applicable file (for example, `designmd lint DESIGN.md`). It checks structural issues, token and file references, and selected component contrast pairs. The upstream one-shot command is `npx @google/design.md lint DESIGN.md`, but `npx` may download the package.
- Do not install dependencies or change package manifests solely to run the validator unless the user requests that. If it is unavailable, perform the checks you can and say that automated validation was not run.
- Use `diff DESIGN.md DESIGN-next.md` only when comparing two existing versions. Use `export` only when the user asks to generate token output for a supported format such as Tailwind or DTCG.
- A successful lint does not prove that an implementation visually matches the design. Review changed UI code and, when available and requested, inspect a rendered preview.

## Completion note

When this skill is active, AcpAgenter prefixes the first visible ACP response with a skill receipt. In your summary, identify the `DESIGN.md` file used or state that none was found, describe which design rules shaped the change, and report whether the CLI validator ran.
