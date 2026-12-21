"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  posixJoin,
  restoreUploadFiles: restoreUploadFilesSafe,
  validatePackedRestoreManifest,
  stageRestoreUploadFiles,
  commitStagedRestoreFiles,
  abortStagedRestoreFiles,
} = require("./backupRestorePaths");
const { rememberBlob, rememberFromFile, readBlob } = require("./clinicUploadBlobs");

const DEFAULT_ROOTS = [
  { name: "prescriptions", relative: path.join("uploads", "prescriptions") },
  { name: "prescription-signatures", relative: path.join("uploads", "prescription-signatures") },
  { name: "dental-authorizations", relative: path.join("uploads", "dental-authorizations") },
  { name: "patient-portal", relative: path.join("uploads", "patient-portal") },
  { name: "admin-document-sync", relative: path.join("uploads", "admin-document-sync") },
  { name: "medical-documents", relative: path.join("uploads", "medical-documents") },
];

const REFERENCE_QUERIES = [
  {
    table: "patient_portal_documents",
    sql: "SELECT id::text AS id, stored_name, byte_size FROM patient_portal_documents WHERE stored_name IS NOT NULL AND stored_name <> ''",
    roots: ["patient-portal", "medical-documents"],
  },
  {
    table: "dental_procedure_authorizations",
    sql: "SELECT id::text AS id, stored_name FROM dental_procedure_authorizations WHERE stored_name IS NOT NULL AND stored_name <> ''",
    roots: ["dental-authorizations"],
  },
  {
    table: "prescription_pdfs",
    sql: "SELECT id::text AS id, stored_name, byte_size FROM prescription_pdfs WHERE stored_name IS NOT NULL AND stored_name <> ''",
    roots: ["prescriptions"],
  },
  {
    table: "prescription_signatures",
    sql: "SELECT id::text AS id, stored_name FROM prescription_signatures WHERE stored_name IS NOT NULL AND stored_name <> ''",
    roots: ["prescription-signatures"],
  },
  {
    table: "admin_portal_document_sync_jobs",
    sql: "SELECT id::text AS id, stored_name, byte_size FROM admin_portal_document_sync_jobs WHERE stored_name IS NOT NULL AND stored_name <> ''",
    roots: ["admin-document-sync"],
  },
];

function hashFile(full) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(full);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function readFileLimited(full) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const stream = fs.createReadStream(full);
    stream.on("data", (chunk) => {
      total += chunk.length;
      chunks.push(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks, total)));
  });
}

function walkFiles(root) {
  const files = [];
  if (!root || !fs.existsSync(root)) return files;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return files;
}

function rootByName(name, roots = DEFAULT_ROOTS) {
  return roots.find((root) => root.name === name) || null;
}

function resolveBackupFilesCwd(env = process.env, fallback = process.cwd()) {
  const configured = env.DENTASYNC_UPLOAD_ROOT || env.UPLOADS_DIR;
  if (configured && String(configured).trim()) {
    return path.resolve(String(configured).trim());
  }
  const candidates = [fallback, path.join(fallback, "backend"), path.join(__dirname, "..")];
  for (const dir of candidates) {
    if (!dir) continue;
    const uploads = path.join(dir, "uploads");
    if (
      fs.existsSync(path.join(uploads, "patient-portal")) ||
      fs.existsSync(path.join(uploads, "prescriptions")) ||
      fs.existsSync(path.join(uploads, "medical-documents"))
    ) {
      return path.resolve(dir);
    }
  }
  return path.resolve(fallback);
}

async function listReferencedUploads(db, { cwd = process.cwd(), roots = DEFAULT_ROOTS } = {}) {
  const referenced = [];
  if (!db || typeof db.query !== "function") return referenced;
  for (const source of REFERENCE_QUERIES) {
    let rows = [];
    try {
      const result = await db.query(source.sql);
      rows = result.rows || [];
    } catch (error) {
      if (error?.code === "42P01" || error?.code === "42703") continue;
      throw error;
    }
    for (const row of rows) {
      const stored = String(row.stored_name || "").replace(/\\/g, "/");
      if (
        !stored.trim() ||
        stored.includes("..") ||
        path.isAbsolute(stored) ||
        /^[a-zA-Z]:/.test(stored) ||
        stored.startsWith("//")
      ) {
        referenced.push({
          table: source.table,
          recordId: row.id,
          relativePath: stored || null,
          missing: true,
          reason: "invalid_stored_name",
        });
        continue;
      }
      let resolved = null;
      for (const rootName of source.roots) {
        const root = rootByName(rootName, roots);
        if (!root) continue;
        const candidate = path.isAbsolute(stored)
          ? stored
          : path.join(cwd, root.relative, path.basename(stored));
        if (fs.existsSync(candidate)) {
          resolved = {
            root: root.name,
            full: candidate,
            relativePath: posixJoin(root.relative, path.basename(stored)),
          };
          break;
        }
        const nested = path.isAbsolute(stored) ? stored : path.join(cwd, stored);
        if (fs.existsSync(nested)) {
          resolved = {
            root: root.name,
            full: nested,
            relativePath: posixJoin(path.relative(cwd, nested)),
          };
          break;
        }
      }
      if (!resolved) {
        const guessed = posixJoin(
          source.roots[0] ? path.join("uploads", source.roots[0], path.basename(stored)) : stored
        );
        const blob = await readBlob(db, guessed);
        if (blob?.buffer?.length) {
          resolved = {
            root: source.roots[0],
            full: null,
            relativePath: guessed,
            buffer: blob.buffer,
            fromBlob: true,
          };
        }
      }
      if (!resolved) {
        referenced.push({
          table: source.table,
          recordId: row.id,
          storedName: stored,
          relativePath: posixJoin(source.roots[0] ? path.join("uploads", source.roots[0], path.basename(stored)) : stored),
          missing: true,
          reason: "missing_referenced_file",
        });
        continue;
      }
      referenced.push({
        table: source.table,
        recordId: row.id,
        storedName: stored,
        ...resolved,
        expectedBytes: row.byte_size == null ? null : Number(row.byte_size),
        missing: false,
      });
    }
  }
  return referenced;
}

function snapshotStat(full) {
  const stat = fs.statSync(full);
  return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
}

async function collectUploadFiles({ cwd = process.cwd(), roots = DEFAULT_ROOTS, db = null, includeBytes = true } = {}) {
  const included = [];
  const problems = [];
  const seen = new Set();

  const referenced = await listReferencedUploads(db, { cwd, roots });
  for (const ref of referenced) {
    if (ref.missing) {
      problems.push(ref);
      continue;
    }
    if (ref.full) seen.add(path.resolve(ref.full));
    if (ref.buffer) {
      if (ref.expectedBytes != null && Number.isFinite(ref.expectedBytes) && ref.expectedBytes !== ref.buffer.length) {
        problems.push({ ...ref, missing: true, reason: "size_mismatch", diskBytes: ref.buffer.length });
        continue;
      }
      const digest = crypto.createHash("sha256").update(ref.buffer).digest("hex");
      included.push({
        root: ref.root,
        relativePath: ref.relativePath.split(path.sep).join("/"),
        byteSize: ref.buffer.length,
        sha256: digest,
        included: true,
        table: ref.table,
        recordId: ref.recordId,
        ...(includeBytes ? { contentBase64: ref.buffer.toString("base64") } : {}),
      });
      continue;
    }
    const first = snapshotStat(ref.full);
    let digest;
    let buffer = null;
    try {
      digest = await hashFile(ref.full);
      if (includeBytes) buffer = await readFileLimited(ref.full);
    } catch {
      problems.push({ ...ref, missing: true, reason: "unreadable_referenced_file" });
      continue;
    }
    const second = snapshotStat(ref.full);
    if (first.size !== second.size || first.mtimeMs !== second.mtimeMs) {
      problems.push({ ...ref, missing: true, reason: "file_changed_during_backup" });
      continue;
    }
    if (ref.expectedBytes != null && Number.isFinite(ref.expectedBytes) && ref.expectedBytes !== first.size) {
      problems.push({ ...ref, missing: true, reason: "size_mismatch", diskBytes: first.size });
      continue;
    }
    if (buffer && crypto.createHash("sha256").update(buffer).digest("hex") !== digest) {
      problems.push({ ...ref, missing: true, reason: "checksum_mismatch" });
      continue;
    }
    const entry = {
      root: ref.root,
      relativePath: ref.relativePath.split(path.sep).join("/"),
      byteSize: first.size,
      sha256: digest,
      included: true,
      table: ref.table,
      recordId: ref.recordId,
    };
    if (includeBytes) entry.contentBase64 = buffer.toString("base64");
    included.push(entry);
    if (buffer && db) {
      await rememberBlob(db, { relativePath: entry.relativePath, buffer }).catch(() => {});
    } else if (ref.full && db) {
      await rememberFromFile(db, { relativePath: entry.relativePath, filePath: ref.full }).catch(() => {});
    }
  }

  for (const root of roots) {
    const absolute = path.isAbsolute(root.relative) ? root.relative : path.join(cwd, root.relative);
    for (const full of walkFiles(absolute)) {
      if (seen.has(path.resolve(full))) continue;
      let first;
      try {
        first = snapshotStat(full);
      } catch {
        problems.push({
          root: root.name,
          relativePath: path.relative(cwd, full).split(path.sep).join("/"),
          missing: true,
          reason: "unreadable_file",
        });
        continue;
      }
      let digest;
      let buffer = null;
      try {
        digest = await hashFile(full);
        if (includeBytes) buffer = await readFileLimited(full);
      } catch {
        problems.push({
          root: root.name,
          relativePath: path.relative(cwd, full).split(path.sep).join("/"),
          missing: true,
          reason: "unreadable_file",
        });
        continue;
      }
      const second = snapshotStat(full);
      if (first.size !== second.size || first.mtimeMs !== second.mtimeMs) {
        problems.push({
          root: root.name,
          relativePath: path.relative(cwd, full).split(path.sep).join("/"),
          missing: true,
          reason: "file_changed_during_backup",
        });
        continue;
      }
      const entry = {
        root: root.name,
        relativePath: path.relative(cwd, full).split(path.sep).join("/"),
        byteSize: first.size,
        sha256: digest,
        included: true,
      };
      if (includeBytes) entry.contentBase64 = buffer.toString("base64");
      included.push(entry);
    }
  }

  const complete = problems.length === 0;
  return {
    included,
    omitted: problems,
    problems,
    fileCount: included.length + problems.length,
    includedBytes: included.reduce((sum, file) => sum + Number(file.byteSize || 0), 0),
    referencedCount: referenced.length,
    coverage: complete ? "complete" : "incomplete",
    complete,
  };
}

function restoreUploadFiles(files, { cwd = process.cwd(), dryRun = true, roots = DEFAULT_ROOTS } = {}) {
  return restoreUploadFilesSafe(files, { cwd, dryRun, roots });
}

function stripFileBytes(files) {
  return (files || []).map((file) => ({
    root: file.root,
    relativePath: file.relativePath,
    byteSize: file.byteSize,
    sha256: file.sha256,
    included: Boolean(file.included),
    reason: file.reason || null,
    table: file.table || null,
    recordId: file.recordId || null,
  }));
}

function describeFileCoverage(files = {}) {
  const rawIncluded = files.included || [];
  const marker = rawIncluded.find((file) => file?.kind === "coverage");
  const included = rawIncluded.filter((file) => file?.kind !== "coverage");
  const omitted = files.omitted || files.problems || [];
  if (marker?.status) {
    return {
      status: marker.status,
      label:
        marker.status === "complete"
          ? "Database and uploaded files"
          : marker.status === "bytes_offsite_only"
            ? "File bytes verified in independent storage; catalog copy is metadata"
            : marker.status === "database_only"
              ? "Database records only — uploaded file bytes were not stored in this archive"
              : "Incomplete — database stored; uploaded X-rays or PDFs were missing and not packed",
      embeddedFilesPresent: Boolean(marker.embeddedFilesPresent),
      packedCount: marker.packedCount ?? included.length,
      omittedCount: omitted.length,
    };
  }
  const packed = included.filter((file) => file.included !== false && (file.contentBase64 || file.sha256));
  const blobsPresent = packed.some((file) => Boolean(file.contentBase64));
  if (omitted.length) {
    return {
      status: "incomplete",
      label: "Incomplete — database stored; uploaded X-rays or PDFs were missing and not packed",
      embeddedFilesPresent: blobsPresent,
      packedCount: packed.length,
      omittedCount: omitted.length,
    };
  }
  if (packed.length && !blobsPresent) {
    return {
      status: "database_only",
      label: "Database records only — uploaded file bytes were not stored in this archive",
      embeddedFilesPresent: false,
      packedCount: packed.length,
      omittedCount: 0,
    };
  }
  return {
    status: packed.length ? "complete" : "no_files",
    label: packed.length ? "Database and uploaded files" : "No uploaded files were present",
    embeddedFilesPresent: blobsPresent,
    packedCount: packed.length,
    omittedCount: 0,
  };
}

module.exports = {
  DEFAULT_ROOTS,
  REFERENCE_QUERIES,
  collectUploadFiles,
  listReferencedUploads,
  restoreUploadFiles,
  validatePackedRestoreManifest,
  stageRestoreUploadFiles,
  commitStagedRestoreFiles,
  abortStagedRestoreFiles,
  stripFileBytes,
  describeFileCoverage,
  hashFile,
  resolveBackupFilesCwd,
};
