// Provider metadata + local availability for the ACP dialogue viewer.
// Dialogues store opaque provider/model ids so the viewer must not assume an
// agent is installed on the machine currently serving the dashboard.

import { PROVIDERS } from "open-sse/config/providers.js";
import { getExecutor } from "open-sse/executors/index.js";
import { resolveInstalledBin } from "open-sse/executors/lib/acpStatus.js";
import { isProviderDisabled } from "@/lib/disabledProviders.js";

export function getDialogueProviderInfo(providerId) {
  if (!providerId) return null;
  const provider = PROVIDERS[providerId];
  // Stale dialogues may reference a provider id that is not registered here
  // (or was never a real provider). Looking it up through getExecutor would
  // construct DefaultExecutor, whose assertKnownProvider throws and turns the
  // entire dialogue list into a 500. Treat unknown ids as opaque metadata.
  let spec = null;
  if (provider) {
    try {
      spec = getExecutor(providerId)?.acp || null;
    } catch {
      spec = null;
    }
  }
  let installed = null;
  if (spec) {
    try {
      installed = Boolean(resolveInstalledBin(spec));
    } catch {
      installed = false;
    }
  }
  return {
    id: providerId,
    label: provider?.display?.name || providerId,
    icon: provider?.display?.icon || null,
    color: provider?.display?.color || null,
    registered: Boolean(provider),
    isAcp: Boolean(spec),
    installed,
    disabled: isProviderDisabled(providerId),
  };
}

/** Every ACP agent registered on this machine, with local install status. */
export function getHostAcpAgents() {
  return Object.keys(PROVIDERS)
    .filter((id) => Boolean(getExecutor(id)?.acp))
    .map((id) => getDialogueProviderInfo(id))
    .sort((a, b) => a.label.localeCompare(b.label));
}
