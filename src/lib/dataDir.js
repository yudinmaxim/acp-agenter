import fs from "node:fs";
import path from "path";
import os from "os";

const APP_NAME = "acp-agenter";
// Pre-rebrand data dir. Migrated once, on first run without DATA_DIR.
const LEGACY_APP_NAME = "9router";

function defaultDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

function legacyDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), LEGACY_APP_NAME);
  }
  return path.join(os.homedir(), `.${LEGACY_APP_NAME}`);
}

// One-shot rename of the pre-rebrand data dir. Only runs for the implicit
// default location: an explicit DATA_DIR is an operator decision and must not
// trigger moves. If the new dir already exists we leave the legacy one alone —
// merging two data dirs is not something a rename can do safely.
function migrateLegacyDir() {
  const from = legacyDir();
  const to = defaultDir();
  if (from === to) return;
  try {
    if (!fs.existsSync(from)) return;
    if (fs.existsSync(to)) {
      console.warn(`[DATA_DIR] legacy '${from}' kept — '${to}' already exists`);
      return;
    }
    fs.renameSync(from, to);
    console.warn(`[DATA_DIR] migrated legacy data dir '${from}' → '${to}'`);
  } catch (e) {
    console.warn(`[DATA_DIR] legacy migration '${from}' → '${to}' failed: ${e?.message || e}`);
  }
}

export function getDataDir() {
  const configured = process.env.DATA_DIR;
  if (!configured) {
    migrateLegacyDir();
    return defaultDir();
  }

  // On Windows, ignore Unix-style absolute paths (e.g. /var/lib/...) that come
  // from a Linux-targeted .env or Docker config — they are not valid here.
  if (process.platform === "win32" && /^\//.test(configured)) {
    console.warn(`[DATA_DIR] '${configured}' is a Unix path on Windows → fallback to default`);
    return defaultDir();
  }

  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") {
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.${APP_NAME}`);
      return defaultDir();
    }
    throw e;
  }
}

export const DATA_DIR = getDataDir();
