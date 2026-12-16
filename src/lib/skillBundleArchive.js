/**
 * Minimal reader for a skill bundle's release tarball.
 *
 * Bundle skills are directories (`SKILL.md`, `references/`, `scripts/`), so the
 * single-file fetcher that serves the raw-URL skills cannot install them. The
 * archive is pinned by tag in `SKILL_BUNDLES`, downloaded once, and unpacked
 * here — no new runtime dependency, and nothing outside `skills/<id>/` is ever
 * written to disk.
 *
 * Only the subset of POSIX tar that GitHub produces is supported: ustar headers,
 * GNU long-name ('L') and pax ('x') records are honoured for the next entry,
 * base-256 sizes are not (release archives stay well below that limit). Every
 * path is validated before it reaches the filesystem.
 */

import zlib from "node:zlib";

const BLOCK_SIZE = 512;

export const BUNDLE_ARCHIVE_LIMITS = {
  maxArchiveBytes: 8 * 1024 * 1024,
  maxExtractedBytes: 16 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  maxFiles: 600,
};

function readString(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function readOctal(block, offset, length) {
  const text = readString(block, offset, length).trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function isUnsafePath(path) {
  if (!path || path.startsWith("/") || /[\0]/.test(path)) return true;
  return path.split("/").some((segment) => segment === ".." || segment === "");
}

/**
 * Parse a (possibly gzipped) tar buffer into regular-file entries.
 * @param {Buffer} buffer
 * @returns {Array<{ path: string, data: Buffer }>}
 */
export function listTarFiles(buffer) {
  const raw = buffer[0] === 0x1f && buffer[1] === 0x8b ? zlib.gunzipSync(buffer) : buffer;
  const files = [];
  let offset = 0;
  let pendingName = null;
  let pendingPaxPath = null;

  while (offset + BLOCK_SIZE <= raw.length) {
    const header = raw.subarray(offset, offset + BLOCK_SIZE);
    // Two zero blocks end the archive; a single one is trailing padding.
    if (header.every((byte) => byte === 0)) break;

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    const nextOffset = dataStart + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    const data = raw.subarray(dataStart, Math.min(dataEnd, raw.length));

    if (typeflag === "L") {
      pendingName = readString(data, 0, data.length);
    } else if (typeflag === "x") {
      const text = data.toString("utf8");
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text);
      pendingPaxPath = match ? match[1] : pendingPaxPath;
    } else if (typeflag === "0" || typeflag === "\0" || typeflag === "7") {
      const path = pendingPaxPath || pendingName || (prefix ? `${prefix}/${name}` : name);
      files.push({ path, data, size });
      pendingName = null;
      pendingPaxPath = null;
    } else {
      // Directories, symlinks and metadata entries are irrelevant here.
      pendingName = null;
      pendingPaxPath = null;
    }

    offset = nextOffset;
  }

  return files;
}

/** Path relative to `<archive root>/<bundle.sourceDir>/`, or null. */
function bundleRelativePath(path, bundle) {
  const segments = path.split("/");
  if (segments.length < 3) return null;
  if (segments[0].includes("..")) return null;
  if (segments[1] !== bundle.sourceDir) return null;
  return segments.slice(2).join("/");
}

/**
 * Group the archive's bundle skills by skill id.
 *
 * @param {Buffer} archive  gzipped or plain tar buffer
 * @param {{ sourceDir: string, skillIds: string[] }} bundle
 * @returns {Map<string, Array<{ path: string, data: Buffer }>>}
 */
export function extractBundleSkills(archive, bundle) {
  const known = new Set(bundle.skillIds || []);
  const result = new Map();
  let fileCount = 0;
  let totalBytes = 0;

  for (const file of listTarFiles(archive)) {
    const relative = bundleRelativePath(file.path, bundle);
    if (!relative) continue;
    const slash = relative.indexOf("/");
    if (slash <= 0) continue;
    const skillId = relative.slice(0, slash);
    if (!known.has(skillId)) continue;
    const skillPath = relative.slice(slash + 1);
    if (isUnsafePath(skillPath)) continue;
    if (file.size > BUNDLE_ARCHIVE_LIMITS.maxFileBytes) continue;

    fileCount += 1;
    totalBytes += file.size;
    if (fileCount > BUNDLE_ARCHIVE_LIMITS.maxFiles || totalBytes > BUNDLE_ARCHIVE_LIMITS.maxExtractedBytes) {
      throw Object.assign(new Error("Архив пакета скиллов превышает допустимый размер"), { status: 413 });
    }

    const entry = result.get(skillId) || [];
    entry.push({ path: skillPath, data: Buffer.from(file.data) });
    result.set(skillId, entry);
  }

  return result;
}

export function isSafeSkillFilePath(path) {
  return !isUnsafePath(path);
}
