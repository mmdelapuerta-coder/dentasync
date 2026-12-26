"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MAX_BLOB_BYTES = 8 * 1024 * 1024;

function posixRelative(relativePath) {
  return String(relativePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

async function rememberBlob(db, { relativePath, buffer }) {
  if (!db || typeof db.query !== "function" || !buffer || !buffer.length) return false;
  if (buffer.length > MAX_BLOB_BYTES) return false;
  const rel = posixRelative(relativePath);
  if (!rel.startsWith("uploads/")) return false;
  const digest = crypto.createHash("sha256").update(buffer).digest("hex");
  const inTransaction = typeof db.release === "function";
  if (inTransaction) {
    await db.query("SAVEPOINT clinic_upload_blob");
  }
  try {
    await db.query(
      `INSERT INTO clinic_upload_blobs (relative_path, sha256, byte_size, content, updated_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT (relative_path) DO UPDATE SET
         sha256 = EXCLUDED.sha256,
         byte_size = EXCLUDED.byte_size,
         content = EXCLUDED.content,
         updated_at = CURRENT_TIMESTAMP`,
      [rel, digest, buffer.length, buffer]
    );
    if (inTransaction) {
      await db.query("RELEASE SAVEPOINT clinic_upload_blob");
    }
    return true;
  } catch (error) {
    if (inTransaction) {
      await db.query("ROLLBACK TO SAVEPOINT clinic_upload_blob").catch(() => {});
    }
    if (error?.code === "42P01" || error?.code === "42703") return false;
    throw error;
  }
}

async function rememberFromFile(db, { relativePath, filePath }) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const buffer = fs.readFileSync(filePath);
  return rememberBlob(db, { relativePath, buffer });
}

async function readBlob(db, relativePath) {
  if (!db || typeof db.query !== "function") return null;
  const rel = posixRelative(relativePath);
  try {
    const result = await db.query(
      `SELECT content, sha256, byte_size FROM clinic_upload_blobs WHERE relative_path = $1`,
      [rel]
    );
    const row = result.rows[0];
    if (!row?.content) return null;
    const buffer = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
    return { buffer, sha256: row.sha256, byteSize: Number(row.byte_size) };
  } catch (error) {
    if (error?.code === "42P01" || error?.code === "42703") return null;
    throw error;
  }
}

function blobKeyCandidates(storedName) {
  const raw = posixRelative(storedName);
  const base = path.posix.basename(raw);
  const keys = [
    raw.startsWith("uploads/") ? raw : `uploads/patient-portal/${base}`,
    `uploads/patient-portal/${base}`,
    `uploads/${base}`,
    base,
    raw,
  ];
  return [...new Set(keys.filter(Boolean))];
}

async function readBlobForStoredName(db, storedName) {
  if (!db || typeof db.query !== "function") return null;
  const base = path.posix.basename(posixRelative(storedName));
  for (const key of blobKeyCandidates(storedName)) {
    const hit = await readBlob(db, key);
    if (hit) return { ...hit, key };
  }
  try {
    const result = await db.query(
      `SELECT relative_path, content, sha256, byte_size
       FROM clinic_upload_blobs
       WHERE relative_path = $1
          OR relative_path LIKE $2
          OR relative_path LIKE $3
       ORDER BY updated_at DESC
       LIMIT 1`,
      [base, `%/${base}`, `%\\${base}`]
    );
    const row = result.rows[0];
    if (!row?.content) return null;
    const buffer = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
    return { buffer, sha256: row.sha256, byteSize: Number(row.byte_size), key: row.relative_path };
  } catch (error) {
    if (error?.code === "42P01" || error?.code === "42703") return null;
    throw error;
  }
}

async function resolveStoredDocument(db, { uploadDirectory, storedName }) {
  const filePath = uploadDirectory && storedName
    ? path.resolve(uploadDirectory, path.basename(String(storedName)))
    : null;
  if (filePath && fs.existsSync(filePath)) {
    return { filePath, buffer: null, source: "disk" };
  }
  const blob = await readBlobForStoredName(db, storedName);
  if (!blob?.buffer) return null;
  if (filePath) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, blob.buffer);
    } catch {
      /* disk restore is best-effort; the buffer is still served */
    }
  }
  const normalized = `uploads/patient-portal/${path.posix.basename(posixRelative(storedName))}`;
  if (blob.key !== normalized) {
    await rememberBlob(db, { relativePath: normalized, buffer: blob.buffer }).catch(() => {});
  }
  return { filePath: filePath && fs.existsSync(filePath) ? filePath : null, buffer: blob.buffer, source: "blob" };
}

function relativeFromAbs(cwd, absPath) {
  return posixRelative(path.relative(cwd, absPath));
}

module.exports = {
  MAX_BLOB_BYTES,
  rememberBlob,
  rememberFromFile,
  readBlob,
  readBlobForStoredName,
  resolveStoredDocument,
  blobKeyCandidates,
  relativeFromAbs,
  posixRelative,
};
