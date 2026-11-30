"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const crypto = require("node:crypto");
const { collectUploadFiles, restoreUploadFiles, describeFileCoverage } = require("../services/backupFiles");

function writeDoc(root, name, body) {
  fs.mkdirSync(root, { recursive: true });
  const full = path.join(root, name);
  fs.writeFileSync(full, body);
  return full;
}

test("collectUploadFiles packs X-rays and PDFs with checksums and fails when a referenced file is missing", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-files-"));
  const xray = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02, 0x03]);
  const pdf = Buffer.from("%PDF-1.4 synthetic\n%%EOF\n");
  writeDoc(path.join(cwd, "uploads", "patient-portal"), "xray.jpg", xray);
  writeDoc(path.join(cwd, "uploads", "prescriptions"), "rx.pdf", pdf);
  const db = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: xray.length }] };
      }
      if (sql.includes("prescription_pdfs")) {
        return { rows: [{ id: "pdf-1", stored_name: "rx.pdf", byte_size: pdf.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.coverage, "complete");
  assert.ok(packed.included.some((file) => file.relativePath.endsWith("xray.jpg") && file.contentBase64));
  assert.ok(packed.included.some((file) => file.relativePath.endsWith("rx.pdf")));

  const missingDb = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-missing", stored_name: "gone.png", byte_size: 12 }] };
      }
      return { rows: [] };
    },
  };
  const incomplete = await collectUploadFiles({ cwd, db: missingDb });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.coverage, "incomplete");
  assert.ok(incomplete.problems.some((item) => item.reason === "missing_referenced_file"));
});

test("restoreUploadFiles writes bytes that still open and rejects checksum mismatch", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-restore-"));
  const body = Buffer.from("%PDF-1.4 drill\n%%EOF\n");
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const restored = restoreUploadFiles(
    [
      {
        relativePath: "uploads/prescriptions/rx.pdf",
        contentBase64: body.toString("base64"),
        sha256: digest,
        included: true,
      },
    ],
    { cwd, dryRun: false }
  );
  assert.equal(restored[0].opened, true);
  const written = fs.readFileSync(path.join(cwd, "uploads", "prescriptions", "rx.pdf"));
  assert.equal(written.equals(body), true);
  assert.throws(
    () =>
      restoreUploadFiles(
        [
          {
            relativePath: "uploads/prescriptions/bad.pdf",
            contentBase64: body.toString("base64"),
            sha256: "0".repeat(64),
            included: true,
          },
        ],
        { cwd, dryRun: true }
      ),
    /checksum mismatch/i
  );
});

test("describeFileCoverage never treats omitted files as complete", () => {
  const coverage = describeFileCoverage({
    included: [{ relativePath: "a.jpg", sha256: "abc", included: true, contentBase64: "YQ==" }],
    omitted: [{ relativePath: "b.pdf", reason: "missing_referenced_file" }],
  });
  assert.equal(coverage.status, "incomplete");
  assert.equal(coverage.embeddedFilesPresent, true);
});
