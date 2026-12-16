// Godot 4.8 skill bundle: pinned metadata and tarball extraction.
//
// The dashboard installs bundle skills from one release tarball, so two things
// must stay true: the archive URL is pinned to a tag rather than a moving
// branch, and only `skills/<id>/…` entries ever reach the skills directory.

import { describe, it, expect } from "vitest";
import zlib from "node:zlib";
import { SKILLS, SKILL_BUNDLES } from "../../src/shared/constants/skills.js";
import { extractBundleSkills, listTarFiles } from "../../src/lib/skillBundleArchive.js";

const BLOCK = 512;

function tarHeader(name, size) {
  const block = Buffer.alloc(BLOCK, 0);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100, 8, "ascii");
  block.write("0000000\0", 108, 8, "ascii");
  block.write("0000000\0", 116, 8, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  block.write("00000000000\0", 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii"); // checksum placeholder
  block.write("0", 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

function makeTar(entries) {
  const parts = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content, "utf8");
    const padding = Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK, 0);
    parts.push(tarHeader(name, data.length), data, padding);
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

const BUNDLE = { id: "godot-4.8", sourceDir: "skills", skillIds: ["godot-core", "godot-ui"] };

function sampleArchive() {
  return makeTar({
    "godot-skills-2.0.0/README.md": "# Godot Skills",
    "godot-skills-2.0.0/skills/godot-core/SKILL.md": "---\nname: godot-core\n---\n",
    "godot-skills-2.0.0/skills/godot-core/scripts/api_lookup.py": "print('lookup')\n",
    "godot-skills-2.0.0/skills/godot-ui/SKILL.md": "---\nname: godot-ui\n---\n",
    "godot-skills-2.0.0/skills/godot-audio/SKILL.md": "not in this bundle stub\n",
    "godot-skills-2.0.0/skills/godot-core/../../evil.txt": "traversal\n",
  });
}

describe("Godot bundle metadata", () => {
  const bundle = SKILL_BUNDLES.find((entry) => entry.id === "godot-4.8");

  it("pins a tag and a commit instead of a moving branch", () => {
    expect(bundle).toBeTruthy();
    expect(bundle.ref).toBe("v2.0.0");
    expect(bundle.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(bundle.archiveUrl).toContain("/refs/tags/v2.0.0");
    expect(bundle.sourceDir).toBe("skills");
  });

  it("declares the requirements from the upstream README", () => {
    const text = bundle.requirements.join(" ");
    expect(text).toContain("Godot 4.8");
    expect(text).toContain("Python 3.9");
    expect(text).toContain(".NET 10");
    expect(bundle.compatibility).toBe("Godot 4.8+");
  });

  it("lists 23 unique skills, each present in the catalogue exactly once", () => {
    expect(bundle.skillIds).toHaveLength(23);
    expect(new Set(bundle.skillIds).size).toBe(23);
    for (const id of bundle.skillIds) {
      const matches = SKILLS.filter((skill) => skill.id === id);
      expect(matches, id).toHaveLength(1);
      expect(matches[0].bundle).toBe(bundle.id);
      expect(matches[0].installed).toBeUndefined();
      expect(matches[0].source).toBeNull();
    }
    const members = SKILLS.filter((skill) => skill.bundle === bundle.id);
    expect(members.map((skill) => skill.id).sort()).toEqual([...bundle.skillIds].sort());
  });

  it("does not reuse the Godot 4.7 tag as the 4.8 version", () => {
    expect(bundle.commit).not.toBe("04c87d200adaf9bf4cb98eb64b2e7062ea8f386f");
  });
});

describe("bundle tarball extraction", () => {
  it("reads a gzipped archive and keeps only bundle skill files", () => {
    const archive = zlib.gzipSync(sampleArchive());
    const extracted = extractBundleSkills(archive, BUNDLE);

    expect([...extracted.keys()].sort()).toEqual(["godot-core", "godot-ui"]);
    const core = Object.fromEntries(extracted.get("godot-core").map((file) => [file.path, file.data.toString("utf8")]));
    expect(core["SKILL.md"]).toContain("name: godot-core");
    expect(core["scripts/api_lookup.py"]).toBe("print('lookup')\n");
    expect(extracted.get("godot-ui").map((file) => file.path)).toEqual(["SKILL.md"]);
  });

  it("ignores archive files outside skills/<id>/ and traversal paths", () => {
    const files = listTarFiles(sampleArchive());
    expect(files.some((file) => file.path.endsWith("README.md"))).toBe(true);

    const extracted = extractBundleSkills(sampleArchive(), BUNDLE);
    const all = [...extracted.values()].flat().map((file) => file.path);
    expect(all.some((path) => path.includes(".."))).toBe(false);
    expect(all.some((path) => path.startsWith("skills/"))).toBe(false);
  });

  it("finds nothing for a skill the archive does not contain", () => {
    const extracted = extractBundleSkills(sampleArchive(), { ...BUNDLE, skillIds: ["godot-4d"] });
    expect(extracted.size).toBe(0);
  });
});
