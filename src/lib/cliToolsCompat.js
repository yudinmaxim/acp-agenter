// Pre-rebrand identifiers still present in users' external tool configs.
//
// `acp-agenter connect` and the dashboard cli-tools routes write provider
// entries into third-party config files (~/.codex, ~/.config/opencode, …).
// Before the rebrand those entries were keyed "9router" with model strings
// "9router/<model>". The files on disk outlive the rename, so readers must
// accept both spellings and writers must clean the legacy key up on apply.

export const CLI_PROVIDER_KEY = "acp-agenter";
export const LEGACY_CLI_PROVIDER_KEYS = ["9router"];
export const CLI_MODEL_PREFIX = "acp-agenter/";
export const LEGACY_CLI_MODEL_PREFIXES = ["9router/"];

export function isOurProviderKey(key) {
  return key === CLI_PROVIDER_KEY || LEGACY_CLI_PROVIDER_KEYS.includes(key);
}

/** Existing provider keys (new preferred, legacy last) present on `container`. */
export function ourProviderKeys(container) {
  if (!container || typeof container !== "object") return [];
  return [CLI_PROVIDER_KEY, ...LEGACY_CLI_PROVIDER_KEYS].filter((k) => container[k]);
}

/** First matching provider entry value, new key preferred over legacy. */
export function getOurProvider(container) {
  for (const k of ourProviderKeys(container)) return container[k];
  return undefined;
}

/** Strip our model prefix ("acp-agenter/x" or legacy "9router/x") → "x". */
export function stripOurModelPrefix(model) {
  if (typeof model !== "string") return null;
  for (const p of [CLI_MODEL_PREFIX, ...LEGACY_CLI_MODEL_PREFIXES]) {
    if (model.startsWith(p)) return model.slice(p.length);
  }
  return null;
}

export function hasOurModelPrefix(model) {
  return stripOurModelPrefix(model) !== null;
}

/** Remove every legacy provider key from a providers/model_providers map. */
export function deleteLegacyProviderKeys(container) {
  if (!container || typeof container !== "object") return;
  for (const k of LEGACY_CLI_PROVIDER_KEYS) delete container[k];
}

/** droid/factory customModels ids: "custom:AcpAgenter-0" now, "custom:9router-0"/"custom:9Router-0" before. */
export function isOurCustomModelId(id) {
  return typeof id === "string" && /^custom:(acp-?agenter|9router)/i.test(id);
}
