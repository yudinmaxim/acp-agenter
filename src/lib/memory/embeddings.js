/**
 * Embedding provider for memory search (phase C2).
 *
 * Reuses the router's own embeddings path instead of a second HTTP client:
 * the configured `memoryEmbeddingModel` ("provider/model") is resolved to a
 * provider connection, and the shared `handleEmbeddingsCore` adapter turns it
 * into a request. That keeps credentials, token refresh and provider quirks in
 * one place.
 *
 * Every failure returns null. Memory is advisory by design (degradation
 * matrix: an embedding provider being down must leave storage and FTS search
 * untouched), so callers never need a try/catch around this.
 */

import { getSettings } from "../localDb.js";
import { saveRequestUsage } from "../usageDb.js";
import { getModelInfo } from "../../sse/services/model.js";
import { getProviderCredentials } from "../../sse/services/auth.js";
import { handleEmbeddingsCore } from "open-sse/handlers/embeddingsCore.js";

/** Settings key holding the embedding model as `provider/model`. */
export const EMBEDDING_MODEL_SETTING = "memoryEmbeddingModel";

/** Longest text sent per item; embedding models truncate anyway and the bill is per token. */
export const MAX_EMBED_CHARS = 8000;

/** The configured model, or "" when semantic search is off. */
export async function getEmbeddingModelSetting() {
  try {
    const settings = await getSettings();
    const value = settings?.[EMBEDDING_MODEL_SETTING];
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

/**
 * Embed texts with the configured model.
 *
 * @param {string[]} texts
 * @returns {Promise<number[][]|null>} one vector per text, or null on any failure
 */
export async function embedTexts(texts) {
  const input = (Array.isArray(texts) ? texts : []).map((text) =>
    String(text ?? "").slice(0, MAX_EMBED_CHARS)
  );
  if (!input.length || input.some((text) => !text.trim())) return null;

  try {
    const modelStr = await getEmbeddingModelSetting();
    if (!modelStr) return null;
    const modelInfo = await getModelInfo(modelStr);
    if (!modelInfo?.provider) return null;

    const credentials = await getProviderCredentials(modelInfo.provider, null, modelInfo.model);
    if (!credentials || credentials.allRateLimited) return null;

    const result = await handleEmbeddingsCore({
      body: { input, model: `${modelInfo.provider}/${modelInfo.model}` },
      modelInfo,
      credentials,
      // The core only uses optional log methods; no logger keeps this quiet.
      log: null,
    });
    if (!result?.success || !result.response) return null;

    const payload = await result.response.json();
    const vectors = (Array.isArray(payload?.data) ? payload.data : []).map((entry) =>
      Array.isArray(entry?.embedding) ? entry.embedding : null
    );
    if (vectors.length !== input.length || vectors.some((vec) => !vec?.length)) return null;

    // Memory embeddings bypass the /v1/embeddings route, so without this the
    // token cost of recall/indexing is invisible in usage stats. The
    // "memory-embedding" endpoint tag lets the stats page break it out.
    const usage = result.usage;
    if (usage && typeof usage === "object" && !usage.estimated) {
      const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.total_tokens ?? 0);
      if (Number.isFinite(prompt) && prompt > 0) {
        saveRequestUsage({
          provider: modelInfo.provider,
          model: modelInfo.model,
          connectionId: credentials.connectionId ?? null,
          tokens: {
            prompt_tokens: prompt,
            completion_tokens: 0,
            total_tokens: Number(usage.total_tokens) || prompt,
          },
          status: "200 OK",
          endpoint: "memory-embedding",
        }).catch(() => {});
      }
    }
    return vectors;
  } catch {
    return null;
  }
}
