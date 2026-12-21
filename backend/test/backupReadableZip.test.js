"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  gzipJson,
  createBackupRecoveryService,
  BACKUP_MAGIC,
  FORMAT_VERSION,
} = require("../services/backupRecovery");
const {
  looksLikeZip,
  packReadableBackupZip,
  unpackReadableBackupZip,
  unpackZipStore,
} = require("../services/backupReadableZip");

function memoryDb() {
  const backups = [];
  const tables = { users: [{ id: "p1" }] };
  async function query(sql, params = []) {
    const text = String(sql);
    if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (text.includes("pg_advisory_unlock")) return { rows: [] };
    if (text.includes("FROM pg_class")) return { rows: [{ name: "users" }, { name: "admin_portal_backups" }] };
    if (text.includes("json_agg")) return { rows: [{ rows: tables.users }] };
    if (text.includes("FROM admin_portal_settings")) return { rows: [{ setting_value: { schedule: "manual" } }] };
    if (text.includes("INSERT INTO admin_portal_backups")) {
      const row = {
        id: "zip-1",
        backup_type: "manual",
        status: "in_progress",
        file_name: "pending.dsb",
        created_at: new Date().toISOString(),
      };
      backups.unshift(row);
      return { rows: [row] };
    }
    if (text.includes("UPDATE admin_portal_backups") && text.includes("status = 'success'")) {
      Object.assign(backups[0], {
        status: "success",
        file_name: params[1],
        byte_size: params[2],
        checksum_sha256: params[3],
        payload: params[8],
        table_count: params[5],
        row_count: params[6],
        pipeline_status: "completed",
        file_manifest: params[15] ? JSON.parse(params[15]) : [],
      });
      return { rows: [backups[0]] };
    }
    if (text.includes("UPDATE admin_portal_backups")) return { rows: backups };
    if (text.includes("INSERT INTO admin_portal_backup_operations")) return { rows: [] };
    if (text.includes("FROM patient_portal_documents") || text.includes("FROM dental_procedure") || text.includes("FROM prescription") || text.includes("FROM admin_portal_document") || text.includes("clinic_upload_blobs")) {
      return { rows: [] };
    }
    if (text.includes("COUNT(*)") && text.includes("admin_portal_backups")) return { rows: [{ count: 1 }] };
    if (text.includes("DELETE FROM admin_portal_backups")) return { rows: [] };
    if (text.includes("SELECT id") && text.includes("backup_type")) return { rows: [] };
    throw new Error(`Unexpected test query: ${text}`);
  }
  return { backups, query, connect: async () => ({ query, release() {} }) };
}

test("readable zip opens in Explorer layout and still parses as a DentaSync archive", () => {
  const gzip = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [{ id: "p1" }] } },
  });
  const zip = packReadableBackupZip(gzip, {
    formatLabel: ".dsb",
    tableCount: 1,
    fileCoverage: { status: "incomplete", label: "missing files" },
    fileManifest: [{ relativePath: "uploads/prescriptions/rx.pdf", reason: "missing_referenced_file" }],
  });
  assert.equal(looksLikeZip(zip), true);
  const files = unpackZipStore(zip);
  assert.ok(String(files["README.txt"]).includes("DentaSync"));
  assert.ok(String(files["MANIFEST.json"]).includes("incomplete"));
  const inner = unpackReadableBackupZip(zip);
  const parsed = JSON.parse(require("zlib").gunzipSync(inner).toString("utf8"));
  assert.equal(parsed.magic, BACKUP_MAGIC);
});

test("createBackup download zip round-trips through parseAndValidatePayload", async () => {
  process.env.BACKUP_SKIP_PG_DUMP = "true";
  const db = memoryDb();
  const service = createBackupRecoveryService({ db, env: { BACKUP_SKIP_PG_DUMP: "true" }, notifyAdmin: async () => 0 });
  const backup = await service.createBackup({ type: "manual", actor: { id: "a1" } });
  const packed = db.backups[0].payload;
  const download = service.prepareDownload(db.backups[0], packed);
  assert.match(download.fileName, /\.zip$/);
  assert.equal(download.contentType, "application/zip");
  const parsed = service.parseAndValidatePayload(download.buffer);
  assert.equal(parsed.magic, BACKUP_MAGIC);
  assert.equal(parsed.tables.users.rows[0].id, "p1");
  assert.equal(backup.status, "success");
});
