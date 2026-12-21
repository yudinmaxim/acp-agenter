import { getSettings } from "../db/repos/settingsRepo.js";

const EMBEDDING_TIMEOUT_MS = 15_000;
const QUERY_EMBEDDING_TIMEOUT_MS = 4_000;
const EMBEDDING_CACHE_TTL_MS = 5 * 60_000;
const EMBEDDING_CACHE_MAX = 256;
const embeddingCache = new Map();

function rememberEmbedding(key, promise) {
  embeddingCache.set(key, { promise, expiresAt: Date.now() + EMBEDDING_CACHE_TTL_MS });
  while (embeddingCache.size > EMBEDDING_CACHE_MAX) {
    embeddingCache.delete(embeddingCache.keys().next().value);
  }
  promise.catch(() => {
    if (embeddingCache.get(key)?.promise === promise) embeddingCache.delete(key);
  });
}

/** Call the existing in-process embeddings route so provider auth/fallback stays centralized. */
export async function embedMemoryText(text, modelOverride = null, { timeoutMs = EMBEDDING_TIMEOUT_MS } = {}) {
  const settings = await getSettings();
  const model = String(modelOverride ?? settings.memory?.embeddingModel ?? "").trim();
  if (!model) return null;

  const cacheKey = `${model}\n${text}`;
  if (timeoutMs <= QUERY_EMBEDDING_TIMEOUT_MS) {
    const cached = embeddingCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    if (cached) embeddingCache.delete(cacheKey);
  }

  const work = (async () => {
    const [
      { getModelInfo },
      { getProviderCredentials, markAccountUnavailable, clearAccountError },
      { handleEmbeddingsCore },
      { updateProviderCredentials, checkAndRefreshToken },
    ] = await Promise.all([
      import("@/sse/services/model.js"),
      import("@/sse/services/auth.js"),
      import("open-sse/handlers/embeddingsCore.js"),
      import("@/sse/services/tokenRefresh.js"),
    ]);
    if (signal.aborted) throw new Error("Embedding request timed out");
    const modelInfo = await getModelInfo(model);
    if (signal.aborted) throw new Error("Embedding request timed out");
    if (!modelInfo?.provider) throw new Error(`Unknown embedding model: ${model}`);
    const excluded = new Set();
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (signal.aborted) throw new Error("Embedding request timed out");
      const credentials = await getProviderCredentials(modelInfo.provider, excluded, modelInfo.model);
      if (signal.aborted) throw new Error("Embedding request timed out");
      if (!credentials || credentials.allRateLimited) throw new Error(lastError || "No available embedding provider connection");
      const refreshed = await checkAndRefreshToken(modelInfo.provider, credentials);
      if (signal.aborted) throw new Error("Embedding request timed out");
      const result = await handleEmbeddingsCore({
        body: { model: `${modelInfo.provider}/${modelInfo.model}`, input: text },
        modelInfo,
        credentials: refreshed,
        signal,
        onCredentialsRefreshed: async (newCredentials) => updateProviderCredentials(credentials.connectionId, {
          ...newCredentials,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active",
        }),
        onRequestSuccess: async () => clearAccountError(credentials.connectionId, credentials, modelInfo.model),
      });
      if (signal.aborted) throw new Error("Embedding request timed out");
      if (result.success) {
        const body = await result.response.json();
        const vector = body?.data?.[0]?.embedding;
        if (!Array.isArray(vector) || vector.length === 0 || !vector.every(Number.isFinite)) {
          throw new Error("Embedding provider returned an invalid vector");
        }
        return { model, vector };
      }
      lastError = result.error || `Embedding provider failed (${result.status || "unknown"})`;
      const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, modelInfo.provider, modelInfo.model);
      if (!shouldFallback) break;
      excluded.add(credentials.connectionId);
    }
    throw new Error(lastError || "Embedding request failed");
  })();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Embedding request timed out")), timeoutMs);
  const signal = controller.signal;
  if (timeoutMs <= QUERY_EMBEDDING_TIMEOUT_MS) rememberEmbedding(cacheKey, work);
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason || new Error("Embedding request timed out")), { once: true })),
    ]);
  } finally {
    clearTimeout(timeout);
    if (!signal.aborted) controller.abort();
  }
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || left.length === 0 || left.length !== right?.length) return null;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (!leftNorm || !rightNorm) return null;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}
