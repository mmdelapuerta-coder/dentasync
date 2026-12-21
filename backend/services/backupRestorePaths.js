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

function safeBackupId(backupId) {
  const cleaned = String(backupId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned) throw restorePathError("Archive path rejected (empty or malformed path).");
  return cleaned.slice(0, 80);
}

function restoreJournalPath(backupId, cwd = process.cwd()) {
  const dir = path.resolve(cwd, "uploads", ".dsb-restore");
  return path.join(dir, `${safeBackupId(backupId)}.journal.json`);
}

function writeRestoreJournal(file, state) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

function readRestoreJournal(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function deleteRestoreJournal(file) {
  try {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* journal cleanup is best-effort */
  }
}

function journalFromStaged(backupId, staged, phase) {
  return {
    version: 1,
    backupId,
    phase,
    files: (staged || []).map((item) => ({
      tmp: item.tmp || null,
      dest: item.dest,
      rootAbs: item.rootAbs,
      relativePath: item.relativePath,
      sha256: item.sha256 || null,
      promoted: Boolean(item.promoted),
    })),
  };
}

function stagedFromJournal(journal) {
  return (journal?.files || []).map((item) => ({ ...item }));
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

function destAlreadyPromoted(item) {
  if (!item?.dest || !fs.existsSync(item.dest)) return false;
  const existing = fs.lstatSync(item.dest);
  if (existing.isSymbolicLink() || existing.isDirectory()) return false;
  if (item.sha256) {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(item.dest)).digest("hex");
    return digest === String(item.sha256).toLowerCase();
  }
  return true;
}

function commitStagedRestoreFiles(staged, { journalFile, backupId, phase = "db_committed" } = {}) {
  for (const item of staged || []) {
    assertNoSymlinkEscape(item.dest, item.rootAbs);
    if (item.promoted || destAlreadyPromoted(item)) {
      if (item.tmp && fs.existsSync(item.tmp)) {
        try {
          fs.unlinkSync(item.tmp);
        } catch {
          /* leftover staging cleanup is best-effort */
        }
      }
      item.tmp = null;
      item.promoted = true;
      if (journalFile) writeRestoreJournal(journalFile, journalFromStaged(backupId, staged, phase));
      continue;
    }
    if (!item.tmp || !fs.existsSync(item.tmp)) {
      throw new Error(`Staged restore file is missing for ${item.relativePath || item.dest}.`);
    }
    if (fs.existsSync(item.dest)) {
      const existing = fs.lstatSync(item.dest);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        throw restorePathError("Archive path rejected (symlink escape).");
      }
      fs.unlinkSync(item.dest);
    }
    fs.renameSync(item.tmp, item.dest);
    item.tmp = null;
    item.promoted = true;
    if (journalFile) writeRestoreJournal(journalFile, journalFromStaged(backupId, staged, phase));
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
        staged.push({
          tmp,
          dest: resolved.dest,
          rootAbs: resolved.rootAbs,
          relativePath: item.relativePath,
          sha256: item.sha256 || null,
          promoted: false,
        });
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
  restoreJournalPath,
  writeRestoreJournal,
  readRestoreJournal,
  deleteRestoreJournal,
  journalFromStaged,
  stagedFromJournal,
};
