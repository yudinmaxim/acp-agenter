/**
 * Automatic `[Relevant memory]` injection for ACP prompts (phase C3).
 *
 * The digest is a once-per-session overview; this is the query-specific part:
 * every prompt is embedded (through the C2 model, when configured) and the
 * semantic top-K is rendered as its own block. No LLM call, one embedding per
 * unique prompt, cached inside the dialogue.
 *
 * Fail-open at every step: no model configured, injection switched off in the
 * dashboard, provider down or no hits all leave the prompt unchanged.
 */

import { getSettings } from "../localDb.js";
import { searchMemory } from "../db/repos/projectMemoryRepo.js";
import {
  RELEVANT_LIMITS,
  clampSetting,
  formatRelevantMemoryBlock,
  relevantCacheKey,
} from "./relevantMemoryFormat.js";

/** Prompts kept per dialogue; a session rarely needs more than its recent turns. */
const CACHE_LIMIT = 50;

/**
 * @param {object} options
 * @param {string} options.projectRoot session cwd
 * @param {string} options.promptText user text of this turn
 * @param {Map<string,string>} [options.cache] per-dialogue prompt-hash cache
 * @returns {Promise<string>} the block, or "" when nothing should be injected
 */
export async function buildRelevantMemoryBlock({ projectRoot, promptText, cache } = {}) {
  const text = String(promptText || "").trim();
  if (!projectRoot || !text) return "";
  try {
    const settings = await getSettings();
    if (settings?.memoryRelevantInject === false) return "";
    const model =
      typeof settings?.memoryEmbeddingModel === "string" ? settings.memoryEmbeddingModel.trim() : "";
    // Without a model there is no semantic signal; FTS on a raw prompt would
    // mostly repeat the digest. Setting the model is what turns this on.
    if (!model) return "";

    const topK = clampSetting(settings?.memorySearchTopK, RELEVANT_LIMITS.topK);
    const maxChars = clampSetting(settings?.memoryRelevantMaxChars, RELEVANT_LIMITS.maxChars);
    const key = relevantCacheKey(projectRoot, text);
    const store = cache instanceof Map ? cache : null;
    if (store?.has(key)) return store.get(key);

    // Project-scope cards only: thread turns are already in the history the
    // child receives, and repeating them would crowd out durable facts.
    const cards = await searchMemory({
      projectRoot,
      q: text,
      scope: "project",
      status: "active",
      limit: topK,
    });
    // The digest carries the structure map once; spending every prompt's
    // budget on the same map would be pure repetition.
    const block = formatRelevantMemoryBlock(
      cards.filter((card) => card.kind !== "structure"),
      { maxChars },
    );
    if (store) {
      if (store.size >= CACHE_LIMIT) store.delete(store.keys().next().value);
      store.set(key, block);
    }
    return block;
  } catch {
    return "";
  }
}
