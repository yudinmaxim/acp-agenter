/**
 * Per-agent proxy overrides, set by the host when it loads ACP agent settings.
 *
 * Default is a direct connection. An agent only goes through a proxy when the
 * operator configured one for that provider in the dashboard. The map lives on
 * module state so every caller in the same process (spawn, usage readers) sees
 * the same value without threading it through every constructor.
 */

const overrides = new Map();

function valid(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return ["http:", "https:"].includes(url.protocol) ? value.trim() : null;
  } catch {
    return null;
  }
}

export function setAgentProxyConfig(providerId, proxyUrl) {
  const value = valid(proxyUrl);
  if (value) overrides.set(String(providerId), value);
  else overrides.delete(String(providerId));
}

export function getAgentProxyConfig(providerId) {
  return overrides.get(String(providerId)) || null;
}

export function getAgentProxyOptions(providerId) {
  const url = getAgentProxyConfig(providerId);
  if (!url) return null;
  return {
    connectionProxyEnabled: true,
    connectionProxyUrl: url,
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
  };
}
