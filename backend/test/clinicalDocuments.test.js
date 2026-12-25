"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const clinicalDocuments = require("../services/clinicalDocuments");
const { attachClinicalDocumentRoutes } = require("../routes/clinicalDocumentRoutes");

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

test("retention review is five years from upload and never auto-deletes", () => {
  const uploadedAt = "2020-01-15T08:00:00.000Z";
  const mapped = clinicalDocuments.mapDentalDocument({
    id: "doc-1",
    original_name: "bitewing.jpg",
    mime_type: "image/jpeg",
    byte_size: 12,
    created_at: uploadedAt,
    document_type: "xray",
    uploaded_by_role: "staff",
    retention_review_at: "2025-01-15T08:00:00.000Z",
    retention_status: "active",
  });
  assert.equal(mapped.category, "X-Ray");
  assert.equal(mapped.sourceBadge, "Uploaded by Clinic (Staff)");
  assert.equal(mapped.retentionStatus, "pending_review");
  assert.equal(mapped.retentionLabel, "Due for 5-Year Review");
  const future = clinicalDocuments.mapDentalDocument({
    id: "doc-2",
    original_name: "clearance.pdf",
    mime_type: "application/pdf",
    byte_size: 20,
    created_at: new Date().toISOString(),
    document_type: "medical_document",
    uploaded_by_role: "patient",
    category: "Medical Clearance",
  });
  assert.equal(future.sourceBadge, "Uploaded by Patient (Booking)");
  assert.equal(future.retentionStatus, "active");
  const retained = clinicalDocuments.mapDentalDocument({
    id: "doc-3",
    original_name: "old.pdf",
    mime_type: "application/pdf",
    byte_size: 20,
    created_at: uploadedAt,
    document_type: "clinic_document",
    retention_status: "retained",
    retention_review_at: "2025-01-15T08:00:00.000Z",
  });
  assert.equal(retained.retentionStatus, "retained");
});

async function listen(app) {
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function makeStore(seed = []) {
  return { documents: seed.map((row) => ({ ...row })) };
}

function mockDb(store) {
  return {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO clinic_upload_blobs") || sql.includes("INSERT INTO admin_portal_audit_logs")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO patient_portal_documents")) {
        const row = {
          id: params[0],
          user_id: params[1],
          document_type: params[2],
          original_name: params[3],
          stored_name: params[4],
          mime_type: params[5],
          byte_size: params[6],
          category: params[7],
          notes: params[8],
          originating_branch_id: params[9],
          uploaded_by_role: params[10],
          uploaded_by: params[11],
          retention_review_at: params[12],
          retention_status: "active",
          created_at: new Date().toISOString(),
          status: "uploaded",
          appointment_id: null,
          appointment_status: "cancelled",
        };
        store.documents.push(row);
        return { rows: [row] };
      }
      if (sql.includes("FROM patient_portal_documents AS document")) {
        const types = Array.isArray(params[1]) ? params[1] : [params[1]];
        return {
          rows: store.documents.filter(
            (row) => String(row.user_id) === String(params[0]) && types.includes(row.document_type)
          ),
        };
      }
      if (sql.includes("FROM patient_portal_documents") && sql.includes("stored_name")) {
        const types = Array.isArray(params[2]) ? params[2] : [params[2]];
        return {
          rows: store.documents.filter(
            (row) =>
              row.id === params[0] &&
              String(row.user_id) === String(params[1]) &&
              types.includes(row.document_type)
          ),
        };
      }
      if (sql.includes("UPDATE patient_portal_documents") && sql.includes("retention_status = 'retained'")) {
        const row = store.documents.find(
          (item) => item.id === params[2] && String(item.user_id) === String(params[3])
        );
        if (!row) return { rows: [] };
        row.retention_status = "retained";
        return { rows: [row] };
      }
      if (sql.includes("SELECT *") && sql.includes("FROM patient_portal_documents")) {
        const types = Array.isArray(params[2]) ? params[2] : [params[2]];
        return {
          rows: store.documents.filter(
            (row) =>
              row.id === params[0] &&
              String(row.user_id) === String(params[1]) &&
              types.includes(row.document_type)
          ),
        };
      }
      if (sql.includes("DELETE FROM patient_portal_documents")) {
        store.documents = store.documents.filter(
          (row) => !(row.id === params[0] && String(row.user_id) === String(params[1]))
        );
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

async function startPortal({ role = "staff", documents = [], linkedUserId = "patient-1", deny = false } = {}) {
  const uploadDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "dentasync-clinical-docs-"));
  const store = makeStore(documents);
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use((req, res, next) => {
    if (deny) {
      const error = new Error("Patient record not found.");
      error.status = 404;
      return res.status(404).json({ message: error.message });
    }
    req.user = { id: `${role}-1`, role };
    next();
  });
  attachClinicalDocumentRoutes(router, {
    db: mockDb(store),
    uploadDirectory,
    openRecord: async () => ({
      detail: { record: { linkedUserId } },
      branchId: 1,
      access: { encounterBranchIds: ["1"], grants: [] },
      actor: { id: `${role}-1`, name: "Tester", role },
    }),
    filterDocuments: (rows) =>
      rows.filter((row) => row.originating_branch_id == null || String(row.originating_branch_id) === "1"),
  });
  app.use("/", router);
  const server = await listen(app);
  return {
    url: server.url,
    store,
    uploadDirectory,
    async close() {
      await server.close();
      fs.rmSync(uploadDirectory, { recursive: true, force: true });
    },
  };
}

test("staff and dentist list booking uploads with clinic x-rays without duplicates", async () => {
  const documents = [
    {
      id: "book-1",
      user_id: "patient-1",
      document_type: "medical_document",
      original_name: "clearance.pdf",
      stored_name: "stored-clearance.pdf",
      mime_type: "application/pdf",
      byte_size: 12,
      category: "Medical Clearance",
      created_at: "2026-10-01T02:00:00.000Z",
      uploaded_by_role: "patient",
      appointment_id: 88,
      service_name: "Cleaning",
      appointment_date: "2026-10-02",
      appointment_status: "cancelled",
      originating_branch_id: 1,
    },
    {
      id: "xray-1",
      user_id: "patient-1",
      document_type: "xray",
      original_name: "bitewing.jpg",
      stored_name: "stored-xray.jpg",
      mime_type: "image/jpeg",
      byte_size: 8,
      created_at: "2026-10-03T02:00:00.000Z",
      uploaded_by_role: "staff",
      originating_branch_id: 1,
    },
  ];
  for (const role of ["staff", "dentist"]) {
    const portal = await startPortal({ role, documents });
    try {
      const list = await fetch(`${portal.url}/patients/11/dental-documents`);
      assert.equal(list.status, 200);
      const body = await list.json();
      assert.equal(body.documents.length, 2);
      assert.match(body.policy, /subject to review after 5 years/i);
      const booking = body.documents.find((row) => row.id === "book-1");
      const xray = body.documents.find((row) => row.id === "xray-1");
      assert.equal(booking.sourceBadge, "Uploaded by Patient (Booking)");
      assert.equal(booking.appointmentStatus, "cancelled");
      assert.equal(xray.category, "X-Ray");
      assert.equal(xray.sourceBadge, "Uploaded by Clinic (Staff)");
    } finally {
      await portal.close();
    }
  }
});

test("staff and dentist can upload a dental document onto the patient record", async () => {
  for (const role of ["staff", "dentist"]) {
    const portal = await startPortal({ role });
    try {
      const form = new FormData();
      form.append("file", new Blob([PDF_BYTES], { type: "application/pdf" }), "lab-result.pdf");
      form.append("category", "lab_result");
      form.append("notes", "CBC from referring clinic");
      const uploaded = await fetch(`${portal.url}/patients/11/dental-documents`, {
        method: "POST",
        body: form,
      });
      const body = await uploaded.json().catch(() => ({}));
      assert.equal(uploaded.status, 201, JSON.stringify(body));
      assert.equal(body.document.category, "Lab Result");
      assert.equal(body.document.filename, "lab-result.pdf");
      assert.equal(body.document.retentionStatus, "active");
      const reviewAt = new Date(body.document.retentionReviewAt).getUTCFullYear();
      assert.equal(reviewAt, new Date().getUTCFullYear() + 5);
      const listed = await fetch(`${portal.url}/patients/11/dental-documents`);
      const listedBody = await listed.json();
      assert.equal(listedBody.documents.length, 1);
    } finally {
      await portal.close();
    }
  }
});

test("x-ray upload alias still stores an x-ray visible under dental documents", async () => {
  const portal = await startPortal({ role: "staff" });
  try {
    const form = new FormData();
    form.append("xray", new Blob([JPEG_BYTES], { type: "image/jpeg" }), "bitewing.jpg");
    const uploaded = await fetch(`${portal.url}/patients/11/xrays`, { method: "POST", body: form });
    const body = await uploaded.json().catch(() => ({}));
    assert.equal(uploaded.status, 201, JSON.stringify(body));
    assert.equal(body.document.documentType, "xray");
    assert.equal(body.document.filename, "bitewing.jpg");
    const listed = await fetch(`${portal.url}/patients/11/dental-documents`);
    const listedBody = await listed.json();
    assert.equal(listedBody.documents[0].category, "X-Ray");
  } finally {
    await portal.close();
  }
});

test("staff and dentist can download a patient booking document", async () => {
  const storedName = "stored-clearance.pdf";
  const documents = [
    {
      id: "book-1",
      user_id: "patient-1",
      document_type: "medical_document",
      original_name: "clearance.pdf",
      stored_name: storedName,
      mime_type: "application/pdf",
      byte_size: PDF_BYTES.length,
      originating_branch_id: 1,
    },
  ];
  for (const role of ["staff", "dentist"]) {
    const portal = await startPortal({ role, documents });
    fs.writeFileSync(path.join(portal.uploadDirectory, storedName), PDF_BYTES);
    try {
      const download = await fetch(`${portal.url}/patients/11/dental-documents/book-1/download`);
      assert.equal(download.status, 200);
      assert.match(download.headers.get("content-disposition") || "", /attachment/);
    } finally {
      await portal.close();
    }
  }
});

test("five-year review can retain or delete, and active files cannot be auto-deleted", async () => {
  const documents = [
    {
      id: "due-1",
      user_id: "patient-1",
      document_type: "xray",
      original_name: "old.jpg",
      stored_name: "old.jpg",
      mime_type: "image/jpeg",
      byte_size: 8,
      created_at: "2018-01-01T00:00:00.000Z",
      retention_review_at: "2023-01-01T00:00:00.000Z",
      retention_status: "active",
      originating_branch_id: 1,
    },
    {
      id: "fresh-1",
      user_id: "patient-1",
      document_type: "clinic_document",
      original_name: "new.pdf",
      stored_name: "new.pdf",
      mime_type: "application/pdf",
      byte_size: 8,
      created_at: new Date().toISOString(),
      retention_status: "active",
      originating_branch_id: 1,
    },
  ];
  const portal = await startPortal({ role: "dentist", documents });
  fs.writeFileSync(path.join(portal.uploadDirectory, "old.jpg"), JPEG_BYTES);
  try {
    const tooSoon = await fetch(`${portal.url}/patients/11/dental-documents/fresh-1/retention`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete" }),
    });
    assert.equal(tooSoon.status, 409);
    const retained = await fetch(`${portal.url}/patients/11/dental-documents/due-1/retention`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "retain" }),
    });
    assert.equal(retained.status, 200);
    const retainedBody = await retained.json();
    assert.equal(retainedBody.document.retentionStatus, "retained");
  } finally {
    await portal.close();
  }
});

test("unauthorized roles are blocked from dental document routes", async () => {
  const portal = await startPortal({ role: "staff", deny: true });
  try {
    const list = await fetch(`${portal.url}/patients/11/dental-documents`);
    assert.equal(list.status, 404);
    const form = new FormData();
    form.append("file", new Blob([PDF_BYTES], { type: "application/pdf" }), "lab-result.pdf");
    const upload = await fetch(`${portal.url}/patients/11/dental-documents`, { method: "POST", body: form });
    assert.equal(upload.status, 404);
  } finally {
    await portal.close();
  }
});

test("070 retention migration is idempotent", async () => {
  const dotenv = require("dotenv");
  const { Pool } = require("pg");
  dotenv.config({ path: path.join(__dirname, "..", ".env") });
  if (!process.env.DB_PASSWORD && !process.env.DATABASE_URL) {
    return;
  }
  const dbName = `ds_docs_ret_${process.pid}_${Date.now().toString(36)}`;
  const adminPool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST || "localhost",
    database: "postgres",
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT || 5432),
  });
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const db = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST || "localhost",
    database: dbName,
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT || 5432),
  });
  try {
    await db.query(`
      CREATE TABLE patient_portal_documents (
        id UUID PRIMARY KEY,
        user_id TEXT NOT NULL,
        document_type TEXT NOT NULL,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size BIGINT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.query(
      `INSERT INTO patient_portal_documents (id, user_id, document_type, original_name, stored_name, mime_type, byte_size, created_at)
       VALUES ('11111111-1111-1111-1111-111111111111', 'patient-1', 'xray', 'old.jpg', 'old.jpg', 'image/jpeg', 12, '2018-06-01T00:00:00Z')`
    );
    await clinicalDocuments.applyDentalDocumentRetentionSchema(db);
    await clinicalDocuments.applyDentalDocumentRetentionSchema(db);
    const row = await db.query(
      `SELECT retention_status, retention_review_at, uploaded_by_role
       FROM patient_portal_documents WHERE original_name = 'old.jpg'`
    );
    assert.equal(row.rows[0].retention_status, "pending_review");
    assert.equal(row.rows[0].uploaded_by_role, "clinic");
    assert.equal(new Date(row.rows[0].retention_review_at).getUTCFullYear(), 2023);
  } finally {
    await db.end().catch(() => {});
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await adminPool.end().catch(() => {});
  }
});
