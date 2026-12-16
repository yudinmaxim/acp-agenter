import pkg from "../../../package.json" with { type: "json" };

// App configuration
export const APP_CONFIG = {
  name: "AcpAgenter",
  description: "AcpAgenter fork",
  version: pkg.version,
};

// GitHub configuration
export const GITHUB_CONFIG = {
  changelogUrl: "https://raw.githubusercontent.com/yudinmaxim/acp-agenter/refs/heads/master/CHANGELOG.md",
  repositoryUrl: "https://github.com/yudinmaxim/acp-agenter",
};

// Updater configuration
export const UPDATER_CONFIG = {
  npmPackageName: "acp-agenter",
  installCmd: "npm i -g acp-agenter",
  installCmdLatest: "npm i -g acp-agenter@latest --prefer-online",
  shutdownCountdownSec: 3,
  exitDelayMs: 500,
  statusPort: 20129,
  statusPollIntervalMs: 1000,
  statusLogTailLines: 8,
  installRetries: 3,
  installRetryDelayMs: 5000,
  lingerAfterDoneMs: 30000,
  waitForExitMinMs: 5000,
  waitForExitMaxMs: 20000,
  waitForExitCheckMs: 500,
  appPort: 20128,
};

// Theme configuration
export const THEME_CONFIG = {
  storageKey: "theme",
  defaultTheme: "system", // "light" | "dark" | "system"
};

// Subscription
export const SUBSCRIPTION_CONFIG = {
  price: 1.0,
  currency: "USD",
  interval: "month",
  planName: "Pro Plan",
};

// API endpoints
export const API_ENDPOINTS = {
  users: "/api/users",
  providers: "/api/providers",
  payments: "/api/payments",
  auth: "/api/auth",
};

export const CONSOLE_LOG_CONFIG = {
  maxLines: 1000,
  pollIntervalMs: 1000,
};

// Client-side store TTL: how long fetched data stays fresh before re-fetching
export const CLIENT_STORE_TTL_MS = 60000;

// Quota chips in the header.
//
// The poll interval and the server cache TTL are both one minute on purpose: the
// server answers from cache for a minute, so a client that polls more often only
// adds requests to our own gateway, never to the provider. `pollIntervalMs` must
// not be lowered below `serverCacheTtlMs` or the two disagree and the cache buys
// nothing.
export const QUOTA_HEADER_CONFIG = {
  pollIntervalMs: 60000,
  serverCacheTtlMs: 60000,
  // How many scales to show before collapsing into a single "+N" chip. Bounded
  // because the chips are not the only thing competing for the header.
  maxChips: 3,
  // Danger detection for the header chips (see shared/utils/quotaLog.js):
  // a drop of this many percentage points between two polls counts as fast
  // consumption, and a remaining percentage at or below `alertLowPct` is
  // critical. One alert per chip and kind per cooldown, so a shrinking window
  // does not produce a toast every minute.
  alertDropPct: 20,
  alertLowPct: 10,
  alertCooldownMs: 30 * 60 * 1000,
};

// Quota auto-ping: keep 5h windows warm by sending a tiny request right after reset.
export const QUOTA_AUTOPING_CONFIG = {
  tickIntervalMs: 60000,                // scheduler tick
  pingLeadMs: 5000,                     // fire once reset passes (within tolerance)
  refreshAheadMs: 300000,               // refetch usage when within 5min of reset
  failureCooldownMs: 900000,            // avoid failed ping spam while upstream/auth is unhealthy
  providers: {
    claude: {
      settingsKey: "claudeAutoPing",    // preserve existing settings contract
      quotaKey: "session (5h)",         // quota key returned by usage handler
      pingModel: "claude-haiku-4-5-20251001",
      pingText: "hi",
      pingMaxTokens: 1,
    },
    codex: {
      settingsKey: "codexAutoPing",
      quotaKey: "session",
      pingWhenResetAtSlides: true,
      resetAtDriftMs: 30000,
      minPingIntervalMs: 600000,
      skipWhenBlockingQuotaExhausted: true,
      // Free and Plus Codex accounts both expose gpt-5.5; avoid fallback probes that waste requests.
      pingModel: "gpt-5.5",
      pingText: "hi",
      pingInstructions: "Reply with OK.",
      pingReasoningEffort: "none",
    },
  },
};

// Re-export from providers.js for backward compatibility
export {
  FREE_PROVIDERS,
  OAUTH_PROVIDERS,
  APIKEY_PROVIDERS,
  WEB_COOKIE_PROVIDERS,
  AI_PROVIDERS,
  AUTH_METHODS,
} from "./providers.js";

// Re-export from models.js for backward compatibility
export {
  PROVIDER_MODELS,
  AI_MODELS,
} from "./models.js";
