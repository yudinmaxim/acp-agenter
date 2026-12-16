<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Host-side tests (hostrunner)

When a test cannot run inside this container (Chrome/E2E, real Xvfb, host PHP
setup, host-only services), do **not** try SSH, `docker.sock`, or direct host
networking. Use the `hostrunner` MCP tools instead:

- `hostrunner_run` — submit a whitelisted host command (`e2e_playwright`,
  `e2e_playwright_ui`, `php_test`, `php_lint`, `phpstan`, `composer_test`) with an
  absolute `cwd` inside `/home/maxim/Projects`.
- `hostrunner_status` — state or final result by job `id`. `queued` / `running`
  mean it is still in flight (keep polling); `ok`, `failed`, `timeout`,
  `cancelled`, `rejected`, `spawn_failed` are terminal. `unknown` means no such
  job in this queue — check the `id`.
- `hostrunner_tail` — stream/read the log while it runs. `logAvailable: false`
  means the process has not started producing output yet, not that the log is
  empty.
- `hostrunner_cancel` — stop a hung job.
- Godot CLI on the host: `godot_version`, `godot_check` (`res://…gd`),
  `godot_import`, `godot_run` (`[frames]`), `godot_export` (`<preset>
  <relative-output>`). Set `cwd` to the project directory (with
  `project.godot`); the container has no Godot, and export needs host export
  templates.

Pass `waitMs: 0` for long E2E runs, then poll `hostrunner_status` until the
status is terminal, using `hostrunner_tail` in between. Never attempt to bypass
the whitelist with a shell command.

## Agent-provided menus

When data from an agent is used to build a menu (ACP modes, models,
`configOptions`, skills, …), **augment our menu with it — never replace our
menu**. Our own entries (model picker, execution mode, AcpAgenter skill, …) stay
first and keep working; agent entries are appended after them and deduplicated
by id. The same holds in the other direction: do not hide an agent option just
because we already render something similar.

## Build

- `npm run build` — webpack release build (used by Docker and CLI packaging).
  Produces a ~67 MB `.next/standalone`.
- `npm run build:turbo` — Turbopack build. Roughly 2.5× faster locally
  (~27 s vs ~65 s here), but dynamic `fs` access in `src/lib` and `open-sse`
  makes Turbopack trace the whole project, so standalone balloons to ~150 MB.
  Use it for quick local checks, never for release artifacts.
- `next.config.mjs` keeps a custom `webpack()` hook (fs/path browser fallbacks +
  watcher ignores). It is not the cause of slow builds — removing it measured
  within noise (~65–70 s either way).
- `GODOT_MCP_ENABLED=0` skips the pinned Go build of `godot-mcp` in the image
  (use it when GitHub or the Go module proxy is unreachable). The Godot MCP is
  then simply absent and `godotMcpTarget()` resolves nothing — sessions work
  unchanged.
- If `__NEXT_PRIVATE_STANDALONE_CONFIG` is exported in the shell environment,
  unset it before building (`env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run
  build`). It pins `outputFileTracingRoot` to a stale path (e.g. `/app`), which
  silently corrupts standalone output.
