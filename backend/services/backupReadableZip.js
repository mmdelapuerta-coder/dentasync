"use strict";

const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;

function crc32(buffer) {
  let crc = ~0;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
}

function u16(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value >>> 0, 0);
  return buf;
}

function u32(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0, 0);
  return buf;
}

function looksLikeZip(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.readUInt32LE(0) === ZIP_LOCAL;
}

function looksLikeGzip(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

function packZipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(String(file.name), "utf8");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data || ""), "utf8");
    const crc = crc32(data);
    const local = Buffer.concat([
      u32(ZIP_LOCAL),
      u16(20),
      u16(0x0800),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      name,
      data,
    ]);
    const central = Buffer.concat([
      u32(ZIP_CENTRAL),
      u16(20),
      u16(20),
      u16(0x0800),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const localBlob = Buffer.concat(locals);
  const centralBlob = Buffer.concat(centrals);
  const end = Buffer.concat([
    u32(ZIP_END),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralBlob.length),
    u32(localBlob.length),
    u16(0),
  ]);
  return Buffer.concat([localBlob, centralBlob, end]);
}

function unpackZipStore(buffer) {
  const files = {};
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === ZIP_LOCAL) {
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const size = buffer.readUInt32LE(offset + 18);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const start = offset + 30 + nameLen + extraLen;
    files[name] = Buffer.from(buffer.subarray(start, start + size));
    offset = start + size;
  }
  return files;
}

function packReadableBackupZip(archiveBuffer, summary = {}) {
  const inner = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer || []);
  const coverage = summary.fileCoverage || {};
  const omitted = Array.isArray(summary.fileManifest)
    ? summary.fileManifest.filter((item) => item?.reason).map((item) => item.relativePath || item.storedName).filter(Boolean)
    : [];
  const readme = [
    "DentaSync clinic backup",
    "",
    "This ZIP is for inspection in Windows Explorer.",
    "Restore only from Admin → Backup & Recovery. Do not open archive.dsb.gz in Word, Photos, or a browser.",
    "",
    `Format: ${summary.formatLabel || ".dsb"}`,
    `Tables: ${summary.tableCount || 0}`,
    `Coverage: ${coverage.status || "unknown"}`,
    coverage.label ? `Note: ${coverage.label}` : "",
    omitted.length ? `Missing packed files: ${omitted.length}` : "Packed files: present or none referenced.",
    "",
    "archive.dsb.gz is the DentaSync restore payload (gzip JSON). MANIFEST.json has counts only.",
  ]
    .filter((line) => line !== "")
    .join("\r\n");
  const manifest = Buffer.from(
    JSON.stringify(
      {
        magic: "DENTASYNC_BACKUP",
        formatLabel: summary.formatLabel || ".dsb",
        tableCount: summary.tableCount || 0,
        rowCount: summary.rowCount || 0,
        coverage: coverage.status || null,
        coverageLabel: coverage.label || null,
        omittedCount: omitted.length,
        omittedPaths: omitted.slice(0, 50),
      },
      null,
      2
    ),
    "utf8"
  );
  return packZipStore([
    { name: "README.txt", data: Buffer.from(readme, "utf8") },
    { name: "MANIFEST.json", data: manifest },
    { name: "archive.dsb.gz", data: inner },
  ]);
}

function unpackReadableBackupZip(buffer) {
  const files = unpackZipStore(buffer);
  return files["archive.dsb.gz"] || files["archive.json.gz"] || null;
}

function innerArchiveBuffer(buffer) {
  if (!buffer) return buffer;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (looksLikeZip(buf)) return unpackReadableBackupZip(buf) || buf;
  return buf;
}

module.exports = {
  crc32,
  looksLikeZip,
  looksLikeGzip,
  packZipStore,
  unpackZipStore,
  packReadableBackupZip,
  unpackReadableBackupZip,
  innerArchiveBuffer,
};
