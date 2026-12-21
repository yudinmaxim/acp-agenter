import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleEmbeddingsCore: vi.fn(),
  markAccountUnavailable: vi.fn(),
}));

vi.mock("../../src/lib/db/repos/settingsRepo.js", () => ({
  getSettings: vi.fn(async () => ({ memory: { embeddingModel: "openai/text-embedding-3-small" } })),
}));
vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: vi.fn(async () => ({ provider: "openai", model: "text-embedding-3-small" })),
}));
vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async () => ({ connectionId: "test-connection", apiKey: "test-key" })),
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(async () => {}),
}));
vi.mock("open-sse/handlers/embeddingsCore.js", () => ({
  handleEmbeddingsCore: mocks.handleEmbeddingsCore,
}));
vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(async () => {}),
  checkAndRefreshToken: vi.fn(async (_provider, credentials) => credentials),
}));

import { embedMemoryText } from "../../src/lib/memory/embeddings.js";

function success(vector = [1, 0]) {
  return {
    success: true,
    response: Response.json({ data: [{ embedding: vector }] }),
  };
}

describe("memory embedding service", () => {
  beforeAll(async () => {
    await Promise.all([
      import("../../src/sse/services/model.js"),
      import("../../src/sse/services/auth.js"),
      import("open-sse/handlers/embeddingsCore.js"),
      import("../../src/sse/services/tokenRefresh.js"),
    ]);
  });

  beforeEach(() => {
    mocks.handleEmbeddingsCore.mockReset();
    mocks.markAccountUnavailable.mockReset();
  });

  it("passes a cancellable signal to the shared embeddings core", async () => {
    mocks.handleEmbeddingsCore.mockImplementation(async ({ signal }) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      return success([0.25, 0.75]);
    });
    const result = await embedMemoryText("successful embedding", "openai/text-embedding-3-small", { timeoutMs: 100 });
    expect(result.vector).toEqual([0.25, 0.75]);
  });

  it("aborts a stalled provider request at the deadline without marking the account unavailable", async () => {
    let receivedSignal;
    mocks.handleEmbeddingsCore.mockImplementation(({ signal }) => {
      receivedSignal = signal;
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ success: false, status: 502, error: "aborted" }), { once: true }));
    });
    const started = Date.now();
    await expect(embedMemoryText("stalled embedding", "openai/text-embedding-3-small", { timeoutMs: 20 }))
      .rejects.toThrow("Embedding request timed out");
    expect(Date.now() - started).toBeLessThan(500);
    expect(receivedSignal.aborted).toBe(true);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent and repeated identical query embeddings", async () => {
    let release;
    mocks.handleEmbeddingsCore.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const first = embedMemoryText("same query", "openai/text-embedding-3-small", { timeoutMs: 1000 });
    const second = embedMemoryText("same query", "openai/text-embedding-3-small", { timeoutMs: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.handleEmbeddingsCore).toHaveBeenCalledTimes(1);
    release(success([1, 0]));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { model: "openai/text-embedding-3-small", vector: [1, 0] },
      { model: "openai/text-embedding-3-small", vector: [1, 0] },
    ]);
  });
});
