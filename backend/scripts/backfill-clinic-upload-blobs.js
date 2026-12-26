"use strict";

// One-time recovery of dental document bytes into clinic_upload_blobs.
// Read-only on source tables. Never deletes. Default is --dry-run.
// Pass --apply to write recovered bytes under uploads/patient-portal/<stored_name>.

const fs = require("fs");
const path = require("path");
const db = require("../db");
const blobs = require("../services/clinicUploadBlobs");

const uploadDirectory = path.join(process.cwd(), "uploads", "patient-portal");

async function main() {
  const apply = process.argv.includes("--apply");
  const documents = await db.query(
    `SELECT document.id,
            document.original_name,
            document.stored_name,
            document.created_at,
            document.user_id,
            COALESCE(record.first_name, '') AS first_name,
            COALESCE(record.last_name, '') AS last_name
     FROM patient_portal_documents AS document
     LEFT JOIN clinic_patient_records AS record
       ON record.linked_user_id::text = document.user_id::text
     ORDER BY document.created_at DESC`
  );

  let already = 0;
  let recovered = 0;
  const missing = [];

  for (const row of documents.rows) {
    const normalized = `uploads/patient-portal/${path.posix.basename(String(row.stored_name || ""))}`;
    const existing = await blobs.readBlob(db, normalized);
    if (existing?.buffer) {
      already += 1;
      continue;
    }
    const diskPath = path.resolve(uploadDirectory, path.basename(String(row.stored_name || "")));
    let buffer = null;
    if (fs.existsSync(diskPath)) {
      buffer = fs.readFileSync(diskPath);
    } else {
      const variant = await blobs.readBlobForStoredName(db, row.stored_name);
      buffer = variant?.buffer || null;
    }
    if (!buffer || !buffer.length) {
      missing.push({
        file: row.original_name,
        patient: `${row.first_name} ${row.last_name}`.trim() || row.user_id || "unknown",
        uploaded: row.created_at,
      });
      continue;
    }
    if (apply) {
      await blobs.rememberBlob(db, { relativePath: normalized, buffer });
    }
    recovered += 1;
  }

  console.log(`Documents scanned: ${documents.rows.length}`);
  console.log(`Already in blob storage: ${already}`);
  console.log(`${apply ? "Recovered" : "Recoverable"}: ${recovered}`);
  console.log(`Unrecoverable: ${missing.length}`);
  if (missing.length) {
    console.log("Unrecoverable documents:");
    for (const item of missing) {
      console.log(`- ${item.file} | ${item.patient} | ${item.uploaded}`);
    }
  }
  if (!apply) console.log("Dry run only. Re-run with --apply to write recovered bytes.");
  await db.end?.();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
