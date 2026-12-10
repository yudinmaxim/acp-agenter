#!/usr/bin/env node

// Postinstall: warm-up SQLite deps into ~/.acp-agenter/runtime so the first
// `acp-agenter` start doesn't need network. Failure here is non-fatal —
// cli.js will retry at runtime if anything is missing.
// `npx acp-agenter …` (npm_command=exec) is typically a one-shot `connect` — skip
// the runtime warm-up; cli.js self-heals it if the server is started later.
if (process.env.npm_command === "exec") process.exit(0);

const { ensureSqliteRuntime } = require("./sqliteRuntime");
const { ensureTrayRuntime } = require("./trayRuntime");
const { ensureHostRunnerRuntime } = require("./hostRunnerRuntime");

try {
  ensureSqliteRuntime({ silent: false });
  console.log("[acp-agenter] runtime SQLite deps ready");
} catch (e) {
  console.warn(`[acp-agenter] runtime warm-up skipped: ${e.message}`);
}

try {
  ensureTrayRuntime({ silent: false });
} catch (e) {
  console.warn(`[acp-agenter] tray runtime skipped: ${e.message}`);
}

try {
  ensureHostRunnerRuntime({ silent: false });
} catch (e) {
  console.warn(`[acp-agenter] host-runner bootstrap skipped: ${e.message}`);
}

process.exit(0);
