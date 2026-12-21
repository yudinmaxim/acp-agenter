import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getAdapter: vi.fn(),
  getModelInfo: vi.fn(),
  getEmbeddingAdapter: vi.fn(),
  reindexMemoryEmbeddings: vi.fn(),
}));

vi.mock("next/server", () => ({ NextResponse: { json: (body, init) => Response.json(body, init) } }));
vi.mock("../../src/lib/localDb", () => ({ getSettings: mocks.getSettings, updateSettings: mocks.updateSettings }));
vi.mock("../../src/lib/db/driver.js", () => ({ getAdapter: mocks.getAdapter }));
vi.mock("../../src/sse/services/model.js", () => ({ getModelInfo: mocks.getModelInfo }));
vi.mock("open-sse/handlers/embeddingProviders/index.js", () => ({ getEmbeddingAdapter: mocks.getEmbeddingAdapter }));
vi.mock("../../src/lib/db/repos/projectMemoryRepo.js", () => ({ reindexMemoryEmbeddings: mocks.reindexMemoryEmbeddings }));

import { GET, PATCH, POST } from "../../src/app/api/project-memory/embeddings/route.js";

describe("project memory embeddings API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ memory: { embeddingModel: "" } });
    mocks.updateSettings.mockResolvedValue({ memory: { embeddingModel: "openai/text-embedding-3-small" } });
    mocks.getAdapter.mockResolvedValue({
      get: vi.fn()
        .mockReturnValueOnce({ count: 2 })
        .mockReturnValueOnce({ count: 5 })
        .mockReturnValueOnce({ id: 8 }),
    });
    mocks.getModelInfo.mockResolvedValue({ provider: "openai", model: "text-embedding-3-small" });
    mocks.getEmbeddingAdapter.mockReturnValue({});
    mocks.reindexMemoryEmbeddings.mockResolvedValue({ done: false, afterId: 7, indexed: 1, failed: 0 });
  });

  it("reports index progress and next cursor", async () => {
    mocks.getSettings.mockResolvedValue({ memory: { embeddingModel: "openai/text-embedding-3-small" } });
    const response = await GET();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ model: "openai/text-embedding-3-small", indexed: 2, total: 5, nextAfterId: 7, done: false });
  });

  it("rejects unknown models and providers without embeddings", async () => {
    mocks.getModelInfo.mockResolvedValueOnce({ provider: null }).mockResolvedValueOnce({ provider: "unsupported", model: "x" });
    mocks.getEmbeddingAdapter.mockReturnValueOnce(null);
    const unknown = await PATCH(new Request("http://localhost/api/project-memory/embeddings", {
      method: "PATCH", body: JSON.stringify({ model: "bad/model" }), headers: { "content-type": "application/json" },
    }));
    expect(unknown.status).toBe(400);
    const unsupported = await PATCH(new Request("http://localhost/api/project-memory/embeddings", {
      method: "PATCH", body: JSON.stringify({ model: "unsupported/x" }), headers: { "content-type": "application/json" },
    }));
    expect(unsupported.status).toBe(400);
  });

  it("saves supported models and forwards resumable reindex parameters", async () => {
    const saved = await PATCH(new Request("http://localhost/api/project-memory/embeddings", {
      method: "PATCH", body: JSON.stringify({ model: "openai/text-embedding-3-small" }), headers: { "content-type": "application/json" },
    }));
    expect(saved.status).toBe(200);
    expect(mocks.updateSettings).toHaveBeenCalledWith({ memory: { embeddingModel: "openai/text-embedding-3-small" } });

    mocks.getSettings.mockResolvedValue({ memory: { embeddingModel: "openai/text-embedding-3-small" } });
    const response = await POST(new Request("http://localhost/api/project-memory/embeddings", {
      method: "POST", body: JSON.stringify({ afterId: 6, projectRoot: "/tmp/project" }), headers: { "content-type": "application/json" },
    }));
    expect(response.status).toBe(200);
    expect(mocks.reindexMemoryEmbeddings).toHaveBeenCalledWith({ afterId: 6, projectRoot: "/tmp/project" });
  });
});
