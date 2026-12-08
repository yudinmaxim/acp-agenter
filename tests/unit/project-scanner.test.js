// Project scanner (phase C2.5): deterministic workspace map + structure card
// lifecycle + digest wiring. Temp DATA_DIR and a synthetic tree, fictional data.

import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "aag-scan-data-"));

let scanner, repo, createAcpServer, buildServer, makeChild, req;

const ROOT = mkdtempSync(path.join(tmpdir(), "aag-scan-proj-"));

function write(rel, content = "") {
  const file = path.join(ROOT, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeAll(async () => {
  scanner = await import("../../src/lib/memory/projectScanner.js");
  repo = await import("../../src/lib/db/repos/projectMemoryRepo.js");
  ({ createAcpServer } = await import("../../open-sse/acp/server.js"));
  ({ buildServer, makeChild, req } = await import("../research/harness.mjs"));

  write("package.json", JSON.stringify({
    name: "demo-map",
    main: "server.js",
    scripts: { dev: "node server.js", build: "next build", test: "vitest run" },
    dependencies: { next: "1.0.0", react: "1.0.0" },
    devDependencies: { vitest: "1.0.0" },
    workspaces: ["packages/*"],
  }, null, 2));
  write("package-lock.json", "{}");
  write("server.js", "");
  write("src/lib/a.js", "");
  write("src/app/page.js", "");
  write("open-sse/acp/server.js", "");
  write("tests/unit/x.test.js", "");
  write("packages/a/package.json", "{}");
  write("README.md", "# Demo project\n\nFixture used by the scanner test.\n");
  write("Dockerfile", "FROM node:24\n");
  write(".github/workflows/ci.yml", "on: push\n");
  // Must never appear in the map.
  write("node_modules/pkg/index.js", "");
  write(".next/cache/blob", "");
  write("dist/bundle.js", "");
});

describe("scanProject", () => {
  it("describes stack, layout and entry points without build dirs", () => {
    const map = scanner.scanProject(ROOT);
    expect(map.title).toBe("Structure: demo-map");
    expect(map.content).toContain("Stack: Node.js, Next.js");
    expect(map.content).toContain("tests: vitest");
    expect(map.content).toContain("Package manager: npm");
    expect(map.content).toContain("Scripts: dev, build, test");
    expect(map.content).toContain("Workspaces: packages/*");
    expect(map.content).toContain("src/ (2 files)");
    expect(map.content).toContain("open-sse/ (1 file)");
    expect(map.content).toContain("Fixture used by the scanner test.");
    expect(map.content).toContain("Docker: Dockerfile");
    expect(map.content).toContain("CI: 1 workflow(s)");
    expect(map.content).not.toContain("node_modules");
    expect(map.content).not.toContain(".next");
    expect(map.content).not.toContain("dist/");

    expect(map.meta.root).toBe(path.resolve(ROOT));
    expect(map.meta.testRunner).toBe("vitest");
    expect(map.meta.entryPoints).toContain("src");
    expect(map.meta.topLevel.map((dir) => dir.name)).toContain("src");
  });

  it("returns null for a missing directory", () => {
    expect(scanner.scanProject("/nonexistent/aag-scanner-root")).toBeNull();
    expect(scanner.scanProject("")).toBeNull();
  });

  it("ranks code dirs before alphabetically-earlier ones and skips shell README blocks", () => {
    const alt = mkdtempSync(path.join(tmpdir(), "aag-scan-alt-"));
    const altWrite = (rel, content = "") => {
      const file = path.join(alt, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    };
    altWrite("package.json", JSON.stringify({ name: "alt-map" }));
    for (let i = 0; i < 5; i++) altWrite(`aaa-assets/f${i}.png`, "x");
    altWrite("src/index.js", "");
    altWrite("README.md", "# Alt\n\nsudo fallocate -l 2G /swapfile_temp\nsudo chmod 600 /swapfile_temp\n\nReal prose about the project.\n");

    const map = scanner.scanProject(alt);
    expect(map.content.indexOf("src/")).toBeLessThan(map.content.indexOf("aaa-assets/"));
    expect(map.content).toContain("README: Real prose about the project.");
    expect(map.content).not.toContain("fallocate");
  });
});

describe("ensureStructureMemory", () => {
  it("writes exactly one scanner card and reuses it while the tree is unchanged", async () => {
    const first = await scanner.ensureStructureMemory({ projectRoot: ROOT });
    expect(first.scanned).toBe(true);
    expect(first.changed).toBe(true);

    const rows = await repo.listMemory({ projectRoot: ROOT, kind: "structure" });
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("scanner");
    expect(rows[0].sourceRef).toBe(`scanner:structure:${ROOT}`);
    expect(typeof rows[0].meta.signature).toBe("string");
    expect(rows[0].meta.scannedAt).toBeTruthy();

    const second = await scanner.ensureStructureMemory({ projectRoot: ROOT });
    expect(second.scanned).toBe(false);
    expect(second.changed).toBe(false);
    expect(await repo.listMemory({ projectRoot: ROOT, kind: "structure" })).toHaveLength(1);
  });

  it("re-scans after a manifest change and upserts the same row", async () => {
    write("package.json", JSON.stringify({
      name: "demo-map",
      main: "server.js",
      scripts: { dev: "node server.js", build: "next build", test: "vitest run", lint: "eslint ." },
      dependencies: { next: "1.0.0", react: "1.0.0" },
      devDependencies: { vitest: "1.0.0" },
      workspaces: ["packages/*"],
    }, null, 2));

    const result = await scanner.ensureStructureMemory({ projectRoot: ROOT });
    expect(result.scanned).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.card.content).toContain("lint");

    const rows = await repo.listMemory({ projectRoot: ROOT, kind: "structure" });
    expect(rows).toHaveLength(1);
    expect(rows[0].revision).toBe(2);
  });

  it("force rewrites even when the signature matches", async () => {
    const result = await scanner.ensureStructureMemory({ projectRoot: ROOT, force: true });
    expect(result.scanned).toBe(true);
    expect(result.changed).toBe(false);
  });

  it("writes a per-project mirror and restores the card without rescanning", async () => {
    const mirrorFile = path.join(ROOT, ".acp-agenter", "project-structure.json");
    expect(existsSync(mirrorFile)).toBe(true);
    const mirror = JSON.parse(readFileSync(mirrorFile, "utf8"));
    expect(mirror.version).toBe(1);
    expect(mirror.signature).toBeTruthy();
    expect(mirror.content).toContain("Project: demo-map");

    // Simulate a wiped DATA_DIR: the mirror alone must rebuild the card.
    const rows = await repo.listMemory({ projectRoot: ROOT, kind: "structure" });
    for (const row of rows) await repo.removeMemory(row.id);
    expect(await repo.listMemory({ projectRoot: ROOT, kind: "structure" })).toHaveLength(0);

    const result = await scanner.ensureStructureMemory({ projectRoot: ROOT });
    expect(result.scanned).toBe(false);
    expect(result.restored).toBe(true);
    expect(result.card.content).toContain("Project: demo-map");

    const after = await repo.listMemory({ projectRoot: ROOT, kind: "structure" });
    expect(after).toHaveLength(1);
    expect(after[0].sourceRef).toBe(`scanner:structure:${ROOT}`);
  });

  it("ignores a stale mirror and rescans when the signature moved on", async () => {
    write("vite.config.ts", "export default {}\n");
    const result = await scanner.ensureStructureMemory({ projectRoot: ROOT });
    expect(result.scanned).toBe(true);
    expect(result.restored).toBe(false);
    expect(result.changed).toBe(true);
  });

  it("no-ops for an unusable root", async () => {
    expect(await scanner.ensureStructureMemory({ projectRoot: "/nonexistent/aag-scanner-root" })).toBeNull();
    expect(await scanner.ensureStructureMemory({ projectRoot: "" })).toBeNull();
  });
});

describe("digest wiring", () => {
  it("session/new scans in the background and the first prompt carries the map", async () => {
    const { server, out, registry } = await buildServer(createAcpServer, {
      modelCatalog: () => [{ modelId: "prov-a/model-a", name: "A" }],
    });
    await server.handle(req(1, "initialize", { params: { protocolVersion: 1 } }));
    await server.handle(req(2, "session/new", { cwd: ROOT, model: "prov-a/model-a" }));
    const sid = out.at(-1).result.sessionId;
    await server.handle(req(3, "session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "осмотрись в проекте" }],
    }));

    const text = (registry.get("prov-a").prompts[0] || []).map((block) => block.text || "").join("\n");
    expect(text).toContain("[Project memory");
    expect(text).toContain("Project structure:");
    expect(text).toContain("Top level:");
    expect(text).toContain("src/");
  });
});
