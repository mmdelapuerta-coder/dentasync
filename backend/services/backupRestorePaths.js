"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const WIN_DRIVE_ABS = /^[a-zA-Z]:[\\/]/;
const WIN_DRIVE_REL = /^[a-zA-Z]:/;
const UNC = /^(?:\\\\|\/\/)[^\\/]+[\\/]/;
const POSIX_ABS = /^\//;

function restorePathError(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = "BACKUP_UNSAFE_PATH";
  return error;
}

function posixJoin(...parts) {
  return parts
    .filter((part) => part != null && part !== "")
    .join("/")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
}

function rootsAsPosix(roots) {
  return (roots || []).map((root) => ({
    name: root.name,
    relativePosix: posixJoin(...String(root.relative || "").split(/[\\/]+/).filter(Boolean)),
    relative: root.relative,
  }));
}

function isUnsafeArchivePath(raw) {
  if (raw == null) return "empty or malformed path";
  const str = String(raw);
  if (!str.trim()) return "empty or malformed path";
  if (str.includes("\0")) return "empty or malformed path";
  if (WIN_DRIVE_ABS.test(str) || WIN_DRIVE_REL.test(str)) return "drive path";
  if (UNC.test(str)) return "UNC path";
  const slashed = str.replace(/\\/g, "/");
  if (POSIX_ABS.test(str) || POSIX_ABS.test(slashed)) return "absolute POSIX path";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(str) && !str.startsWith("uploads")) return "absolute POSIX path";
  return null;
}

function normalizeArchiveRelativePath(raw) {
  const reason = isUnsafeArchivePath(raw);
  if (reason) {
    throw restorePathError(`Archive path rejected (${reason}).`);
  }
  const posix = String(raw)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/\.\//g, "/");
  if (!posix || posix === "." || posix.endsWith("/")) {
    throw restorePathError("Archive path rejected (empty or malformed path).");
  }
  const segments = posix.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || segment === "~") {
      throw restorePathError("Archive path rejected (path traversal).");
    }
    if (segment.includes("\0")) {
      throw restorePathError("Archive path rejected (empty or malformed path).");
    }
  }
  const cleaned = segments.filter((segment) => segment && segment !== ".").join("/");
  if (!cleaned) {
    throw restorePathError("Archive path rejected (empty or malformed path).");
  }
  return cleaned;
}

function matchingRoot(normalized, roots) {
  const catalog = rootsAsPosix(roots);
  return (
    catalog.find(
      (root) =>
        root.relativePosix &&
        (normalized === root.relativePosix || normalized.startsWith(`${root.relativePosix}/`))
    ) || null
  );
}

function isInsideResolved(rootAbs, targetAbs) {
  const rootReal = path.resolve(rootAbs);
  const targetReal = path.resolve(targetAbs);
  const relative = path.relative(rootReal, targetReal);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolveSafeDestination(relativePath, { cwd, roots }) {
  const normalized = normalizeArchiveRelativePath(relativePath);
  const root = matchingRoot(normalized, roots);
  if (!root) {
    throw restorePathError("Archive path rejected (invalid upload root).");
  }
  const rootAbs = path.resolve(cwd, ...root.relativePosix.split("/"));
  const dest = path.resolve(cwd, ...normalized.split("/"));
  if (!isInsideResolved(rootAbs, dest)) {
    throw restorePathError("Archive path rejected (escapes allowed upload root).");
  }
  return { normalized, dest, rootAbs, rootName: root.name };
}

function lstatIfExists(full) {
  try {
    return fs.lstatSync(full);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
}

function assertNoSymlinkEscape(dest, rootAbs) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootAbs);
  } catch {
    rootStat = null;
  }
  if (rootStat?.isSymbolicLink()) {
    throw restorePathError("Archive path rejected (symlink escape).");
  }
  let rootReal = rootAbs;
  if (rootStat) {
    rootReal = fs.realpathSync(rootAbs);
  }

  const chain = [];
  let current = dest;
  for (let i = 0; i < 64; i += 1) {
    chain.push(current);
    if (path.resolve(current) === path.resolve(rootAbs)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const entry of chain) {
    const stat = lstatIfExists(entry);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw restorePathError("Archive path rejected (symlink escape).");
    }
    const real = fs.realpathSync(entry);
    if (path.resolve(entry) === path.resolve(rootAbs)) continue;
    if (!isInsideResolved(rootReal, real) && path.resolve(real) !== path.resolve(rootReal)) {
      throw restorePathError("Archive path rejected (symlink escape).");
    }
  }
}

function packedFileLooksLikeLink(file) {
  const type = String(file?.type || file?.entryType || "").toLowerCase();
  if (type === "symlink" || type === "link" || type === "symboliclink") return true;
  if (file?.linkname || file?.symlink || file?.symbolicLink) return true;
  if (file?.mode && (Number(file.mode) & 0o120000) === 0o120000) return true;
  return false;
}

function validatePackedRestoreManifest(files, { roots } = {}) {
  const prepared = [];
  const seen = new Set();
  for (const file of files || []) {
    if (file?.kind === "coverage") continue;
    if (file?.included === false || file?.reason) {
      throw restorePathError(
        `Backup is incomplete: ${file.relativePath || "a referenced file"} was not packed (${file.reason || "missing"}).`
      );
    }
    if (packedFileLooksLikeLink(file)) {
      throw restorePathError("Archive path rejected (symlink escape).");
    }
    if (!file?.relativePath) {
      if (!file?.contentBase64) continue;
      throw restorePathError("Archive path rejected (empty or malformed path).");
    }
    const normalized = normalizeArchiveRelativePath(file.relativePath);
    if (!matchingRoot(normalized, roots)) {
      throw restorePathError("Archive path rejected (invalid upload root).");
    }
    if (seen.has(normalized)) {
      throw restorePathError("Archive path rejected (duplicate destination).");
    }
    seen.add(normalized);
    if (!file.contentBase64) {
      prepared.push({
        relativePath: normalized,
        buffer: null,
        sha256: file.sha256 || null,
        byteSize: file.byteSize || 0,
      });
      continue;
    }
    let buffer;
    try {
      buffer = Buffer.from(String(file.contentBase64), "base64");
    } catch {
      throw restorePathError(`Packed file is unreadable: ${normalized}`);
    }
    if (!buffer.length && file.contentBase64) {
      /* empty files are allowed when the archive explicitly packed them */
    }
    const digest = crypto.createHash("sha256").update(buffer).digest("hex");
    if (file.sha256 && digest !== String(file.sha256).toLowerCase()) {
      throw new Error(`File checksum mismatch for ${normalized}.`);
    }
    prepared.push({
      relativePath: normalized,
      buffer,
      sha256: digest,
      byteSize: buffer.length,
    });
  }
  return prepared;
}

function abortStagedRestoreFiles(staged) {
  for (const item of staged || []) {
    try {
      if (item.tmp && fs.existsSync(item.tmp)) fs.unlinkSync(item.tmp);
    } catch {
      /* staging cleanup is best-effort and must not touch unrelated files */
    }
  }
}

function commitStagedRestoreFiles(staged) {
  for (const item of staged || []) {
    assertNoSymlinkEscape(item.dest, item.rootAbs);
    if (fs.existsSync(item.dest)) {
      const existing = fs.lstatSync(item.dest);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        abortStagedRestoreFiles(staged);
        throw restorePathError("Archive path rejected (symlink escape).");
      }
      fs.unlinkSync(item.dest);
    }
    fs.renameSync(item.tmp, item.dest);
    item.tmp = null;
  }
}

function stageRestoreUploadFiles(files, { cwd, roots, dryRun = false } = {}) {
  const prepared = validatePackedRestoreManifest(files, { roots });
  const staged = [];
  const restored = [];
  try {
    for (const item of prepared) {
      const resolved = resolveSafeDestination(item.relativePath, { cwd, roots });
      assertNoSymlinkEscape(resolved.dest, resolved.rootAbs);
      if (item.buffer && item.sha256) {
        const again = crypto.createHash("sha256").update(item.buffer).digest("hex");
        if (again !== item.sha256) {
          throw new Error(`File checksum mismatch for ${item.relativePath}.`);
        }
      }
      if (!dryRun && item.buffer) {
        fs.mkdirSync(path.dirname(resolved.dest), { recursive: true });
        assertNoSymlinkEscape(resolved.dest, resolved.rootAbs);
        const tmp = `${resolved.dest}.dsb-staging-${crypto.randomBytes(8).toString("hex")}`;
        if (!isInsideResolved(resolved.rootAbs, tmp) && path.dirname(tmp) !== path.dirname(resolved.dest)) {
          throw restorePathError("Archive path rejected (escapes allowed upload root).");
        }
        const fd = fs.openSync(tmp, "wx");
        try {
          fs.writeSync(fd, item.buffer);
        } finally {
          fs.closeSync(fd);
        }
        staged.push({ tmp, dest: resolved.dest, rootAbs: resolved.rootAbs, relativePath: item.relativePath });
      }
      restored.push({
        relativePath: item.relativePath,
        byteSize: item.byteSize,
        sha256: item.sha256,
        dest: resolved.dest,
        opened: false,
      });
    }
  } catch (error) {
    abortStagedRestoreFiles(staged);
    throw error;
  }
  return { prepared, staged, restored };
}

function restoreUploadFiles(files, { cwd = process.cwd(), roots, dryRun = true } = {}) {
  const { staged, restored } = stageRestoreUploadFiles(files, { cwd, roots, dryRun });
  if (dryRun) {
    return restored.map((item) => ({ ...item, opened: false }));
  }
  try {
    commitStagedRestoreFiles(staged);
  } catch (error) {
    abortStagedRestoreFiles(staged);
    throw error;
  }
  return restored.map((item) => {
    const opened = Boolean(item.dest) && fs.existsSync(item.dest) && !fs.lstatSync(item.dest).isSymbolicLink();
    return { ...item, opened };
  });
}

module.exports = {
  posixJoin,
  normalizeArchiveRelativePath,
  validatePackedRestoreManifest,
  resolveSafeDestination,
  stageRestoreUploadFiles,
  commitStagedRestoreFiles,
  abortStagedRestoreFiles,
  restoreUploadFiles,
  isInsideResolved,
};
