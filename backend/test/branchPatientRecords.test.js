"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const dotenv = require("dotenv");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const dbName = `ds_branch_records_${process.pid}_${Date.now().toString(36)}`;
const adminPool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST || "localhost",
  database: "postgres",
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT || 5432),
});
process.env.DB_NAME = dbName;

function sqlFile(name) {
  return fs.readFileSync(path.join(__dirname, "..", "migrations", name), "utf8");
}

test("Staff lists patients with booked appointments at their assigned branch; dentists keep cross-branch history restricted", async (t) => {
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const db = require("../db");
  db.on("error", () => {});
  const { resolveAppSecrets } = require("../lib/securityConfig");
  const { applyClinicBranchSchema } = require("../services/clinicBranches");
  const { applyBranchOperationSchema } = require("../services/branchAccess");
  const patientBranchBooking = require("../services/patientBranchBooking");
  const branchCheckIn = require("../services/branchCheckIn");
  const { createStaffPortalRouter } = require("../routes/staffPortal");
  const { createDentistPortalRouter } = require("../routes/dentistPortal");
  const { createAdminPortalRouter } = require("../routes/adminPortal");
  const { authenticateToken } = require("../middleware/authMiddleware");

  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await adminPool.end();
  });

  await db.query(sqlFile("000_create_users.sql"));
  await db.query(sqlFile("002_create_patient_portal.sql"));
  await db.query(sqlFile("004_create_staff_portal.sql"));
  await db.query(sqlFile("005_create_admin_portal.sql"));
  await db.query(sqlFile("006_create_dentist_portal.sql"));
  await db.query(sqlFile("009_create_clinical_patient_records.sql"));
  await db.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS rfid_tag TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS patient_category TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS patient_id TEXT;
    ALTER TABLE clinic_patient_treatments ADD COLUMN IF NOT EXISTS originating_branch_id BIGINT;
    ALTER TABLE clinic_patient_treatments ADD COLUMN IF NOT EXISTS diagnosis_notes TEXT;
    ALTER TABLE clinic_patient_treatments ADD COLUMN IF NOT EXISTS amount_charged NUMERIC(10,2) DEFAULT 0;
    ALTER TABLE clinic_patient_treatments ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(10,2) DEFAULT 0;
    ALTER TABLE patient_portal_documents ADD COLUMN IF NOT EXISTS originating_branch_id BIGINT;
    CREATE TABLE IF NOT EXISTS admin_portal_dentist_profiles (
      user_id TEXT PRIMARY KEY,
      specialization TEXT,
      catalog_dentist_id TEXT,
      can_approve_cross_branch_access BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE IF NOT EXISTS clinic_daily_queue_counters (
      clinic_date DATE NOT NULL,
      prefix TEXT NOT NULL,
      last_sequence INTEGER NOT NULL,
      PRIMARY KEY (clinic_date, prefix)
    );
    CREATE TABLE IF NOT EXISTS admin_portal_settings (setting_key TEXT PRIMARY KEY, setting_value JSONB);
    CREATE TABLE IF NOT EXISTS admin_portal_audit_logs (
      id BIGSERIAL PRIMARY KEY,
      actor_id TEXT,
      actor_role TEXT,
      action TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(sqlFile("026_queue_wait_estimates.sql")).catch(() => {});
  await db.query(sqlFile("010_create_staff_operations.sql")).catch(() => {});
  await db.query(`ALTER TABLE staff_portal_invoices ADD COLUMN IF NOT EXISTS branch_id BIGINT`).catch(() => {});
  await db.query(sqlFile("016_staff_walkin_qr.sql"));
  await applyClinicBranchSchema(db);
  await applyBranchOperationSchema(db);
  await patientBranchBooking.applyPatientBranchBookingSchema(db);
  await branchCheckIn.applyBranchCheckInSchema(db);
  await db.query(sqlFile("056_cross_branch_record_access.sql")).catch(() => {});

  const main = await db.query(`SELECT id FROM clinic_branches WHERE is_main`);
  const branchB = await db.query(
    `INSERT INTO clinic_branches (branch_code, name, address, contact_number, email, is_main, status, rfid_enabled, qr_enabled)
     VALUES ('BR-B', 'Branch B', 'B Street', '09170002222', 'b@example.test', FALSE, 'active', TRUE, TRUE)
     RETURNING id`
  );
  await db.query(`UPDATE clinic_branches SET name = 'Branch A' WHERE id = $1`, [main.rows[0].id]);
  const branchA = main.rows[0].id;
  const branchBId = branchB.rows[0].id;

  async function addUser(role, email, first, extra = {}) {
    const result = await db.query(
      `INSERT INTO users (first_name, last_name, email, phone, password_hash, role, is_verified, status, rfid_tag, patient_category)
       VALUES ($1, 'Scope', $2, $3, 'synthetic-hash', $4, TRUE, 'Active', $5, 'regular')
       RETURNING id`,
      [first, email, `09${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, role, extra.rfid || null]
    );
    return result.rows[0].id;
  }

  const patientA = await addUser("patient", "a.only@example.test", "Alpha");
  const patientB = await addUser("patient", "b.only@example.test", "Bravo");
  const patientBoth = await addUser("patient", "both@example.test", "Both");
  const patientNone = await addUser("patient", "none@example.test", "None", { rfid: "RFIDNONE01" });
  const patientDup = await addUser("patient", "dup@example.test", "Duplo");
  const staffA = await addUser("staff", "staff.a@example.test", "Sable");
  const staffB = await addUser("staff", "staff.b@example.test", "Soren");
  const dentistA = await addUser("dentist", "dentist.a@example.test", "Dana");
  const dentistB = await addUser("dentist", "dentist.b@example.test", "Dora");
  const dentistBoth = await addUser("dentist", "dentist.ab@example.test", "Drew");
  const admin = await addUser("admin", "admin.scope@example.test", "Ada");

  await db.query(
    `INSERT INTO clinic_branch_assignments (user_id, branch_id) VALUES
     ($1, $2), ($3, $4), ($5, $2), ($6, $4), ($7, $2), ($7, $4)`,
    [staffA, branchA, staffB, branchBId, dentistA, dentistB, dentistBoth]
  );
  await db.query(
    `INSERT INTO admin_portal_dentist_profiles (user_id, catalog_dentist_id) VALUES
     ($1, 'dr-dana'), ($2, 'dr-dora'), ($3, 'dr-drew')`,
    [String(dentistA), String(dentistB), String(dentistBoth)]
  );

  async function book(userId, branchId, dentistId, dentistName, status, time = "09:00") {
    const result = await db.query(
      `INSERT INTO patient_portal_appointments (
         user_id, service_id, service_name, dentist_id, dentist_name,
         appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
       ) VALUES (
         $1, 'cleaning', 'Cleaning', $2, $3,
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date, $4::time, 'self_pay', 500, $5, $6
       ) RETURNING id`,
      [String(userId), dentistId, dentistName, time, status, branchId]
    );
    return result.rows[0].id;
  }

  await book(patientA, branchA, String(dentistA), "Dr. Dana Scope", "confirmed", "09:00");
  await book(patientB, branchBId, String(dentistB), "Dr. Dora Scope", "confirmed", "10:00");
  await book(patientBoth, branchA, String(dentistA), "Dr. Dana Scope", "confirmed", "11:00");
  await book(patientBoth, branchBId, String(dentistB), "Dr. Dora Scope", "confirmed", "12:00");
  await book(patientDup, branchA, String(dentistA), "Dr. Dana Scope", "confirmed", "13:00");
  await book(patientDup, branchA, String(dentistA), "Dr. Dana Scope", "confirmed", "14:00");
  await book(patientNone, branchA, String(dentistA), "Dr. Dana Scope", "pending", "15:00");

  async function recordFor(userId, code, first) {
    const result = await db.query(
      `INSERT INTO clinic_patient_records (record_code, first_name, last_name, linked_user_id)
       VALUES ($1, $2, 'Scope', $3) RETURNING id`,
      [code, first, String(userId)]
    );
    return result.rows[0].id;
  }

  const recordA = await recordFor(patientA, "CR-A", "Alpha");
  const recordB = await recordFor(patientB, "CR-B", "Bravo");
  const recordBoth = await recordFor(patientBoth, "CR-BOTH", "Both");
  const recordNone = await recordFor(patientNone, "CR-NONE", "None");
  const recordDup = await recordFor(patientDup, "CR-DUP", "Duplo");

  await db.query(
    `INSERT INTO clinic_patient_treatments (
       clinical_record_id, treatment, dentist_name, status, diagnosis_notes, originating_branch_id
     ) VALUES
       ($1, 'A filling', 'Dr. Dana Scope', 'completed', 'Secret A note', $2),
       ($3, 'B filling', 'Dr. Dora Scope', 'completed', 'Secret B note', $4),
       ($5, 'A dual', 'Dr. Dana Scope', 'completed', 'Dual A note', $2),
       ($5, 'B dual', 'Dr. Dora Scope', 'completed', 'Dual B note', $4)`,
    [recordA, branchA, recordB, branchBId, recordBoth]
  );

  const app = express();
  app.use(express.json());
  app.use("/api/staff", createStaffPortalRouter({ db, authenticateToken, notifyStaff: async () => 0, notifyDentist: async () => 0 }));
  app.use("/api/dentist", createDentistPortalRouter({ db, authenticateToken }));
  app.use("/api/admin", createAdminPortalRouter({ db, authenticateToken, passwordResetService: { requestReset: async () => ({}) } }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { jwtSecret } = resolveAppSecrets(process.env);
  const tokenFor = (id, role) => jwt.sign({ id: String(id), role }, jwtSecret, { expiresIn: "1h" });

  async function request(method, urlPath, { token, body, headers = {}, form } = {}) {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        ...(form ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: form || (body ? JSON.stringify(body) : undefined),
    });
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return {
        status: response.status,
        body: Buffer.from(await response.arrayBuffer()),
        contentType,
      };
    }
    const text = await response.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    return { status: response.status, body: parsed };
  }

  const tStaffA = tokenFor(staffA, "staff");
  const tStaffB = tokenFor(staffB, "staff");
  const tDentA = tokenFor(dentistA, "dentist");
  const tDentB = tokenFor(dentistB, "dentist");
  const tDentBoth = tokenFor(dentistBoth, "dentist");
  const tAdmin = tokenFor(admin, "admin");

  function names(payload) {
    return (payload.patients || payload.records || []).map((row) => row.fullName || row.patientName || `${row.firstName || ""} ${row.lastName || ""}`.trim());
  }

  const listA = await request("GET", "/api/staff/patients", { token: tStaffA });
  assert.equal(listA.status, 200, JSON.stringify(listA.body));
  assert.equal(names(listA.body).includes("Alpha Scope"), true);
  assert.equal(names(listA.body).includes("Bravo Scope"), false);
  assert.equal(names(listA.body).includes("None Scope"), true);
  assert.equal(names(listA.body).includes("Duplo Scope"), true);
  assert.equal(listA.body.total, names(listA.body).length);

  const spoof = await request("GET", `/api/staff/patients?branchId=${branchBId}&search=Bravo`, { token: tStaffA });
  assert.equal(names(spoof.body).includes("Bravo Scope"), false);

  const listB = await request("GET", "/api/staff/patients", { token: tStaffB });
  assert.equal(names(listB.body).includes("Bravo Scope"), true);
  assert.equal(names(listB.body).includes("Alpha Scope"), false);

  const bothA = await request("GET", `/api/staff/patients/${recordBoth}`, { token: tStaffA });
  assert.equal(bothA.status, 200, JSON.stringify(bothA.body));
  const bothATreatments = bothA.body.patient.treatments.map((row) => row.treatment);
  assert.deepEqual(bothATreatments, ["A dual"]);
  assert.equal(JSON.stringify(bothA.body).includes("Dual B note"), false);

  const bothB = await request("GET", `/api/staff/patients/${recordBoth}`, { token: tStaffB });
  assert.equal(bothB.body.patient.treatments.map((row) => row.treatment).join(), "B dual");
  assert.equal(JSON.stringify(bothB.body).includes("Dual A note"), false);

  const denyB = await request("GET", `/api/staff/patients/${recordA}`, { token: tStaffB });
  assert.equal(denyB.status, 404);
  assert.equal(denyB.body.patient, undefined);
  assert.equal(JSON.stringify(denyB.body).includes("Secret A note"), false);
  assert.equal(JSON.stringify(denyB.body).includes("Alpha"), false);

  const allowPending = await request("GET", `/api/staff/patients/${recordNone}`, { token: tStaffA });
  assert.equal(allowPending.status, 200, JSON.stringify(allowPending.body));
  assert.equal(allowPending.body.patient?.fullName, "None Scope");

  const chartDeny = await request("GET", `/api/staff/patients/${recordB}/dental-chart`, { token: tStaffA });
  assert.equal(chartDeny.status, 404);

  const rxDeny = await request("GET", `/api/staff/patients/${recordB}/prescriptions`, { token: tStaffA });
  assert.equal(rxDeny.status, 404);

  const searchB = await request("GET", "/api/staff/patients?search=Bravo", { token: tStaffA });
  assert.equal(searchB.status, 200);
  assert.equal(names(searchB.body).includes("Bravo Scope"), false);
  assert.equal(JSON.stringify(searchB.body).includes("Secret B"), false);

  const xrayDeny = await request("GET", `/api/staff/patients/${recordB}/xrays`, { token: tStaffA });
  assert.equal(xrayDeny.status, 404);
  assert.equal(xrayDeny.body.xrays, undefined);
  assert.equal(JSON.stringify(xrayDeny.body).includes("Bravo"), false);
  const docsDeny = await request("GET", `/api/staff/patients/${recordB}/documents`, { token: tStaffA });
  assert.equal(docsDeny.status, 404);
  const attachDeny = await request("GET", `/api/staff/patients/${recordB}/attachments`, { token: tStaffA });
  assert.equal(attachDeny.status, 404);
  const medDeny = await request("GET", `/api/staff/patients/${recordB}/medical-documents`, { token: tStaffA });
  assert.equal(medDeny.status, 404);

  const xrayAllow = await request("GET", `/api/staff/patients/${recordA}/xrays`, { token: tStaffA });
  assert.equal(xrayAllow.status, 200, JSON.stringify(xrayAllow.body));
  assert.ok(Array.isArray(xrayAllow.body.xrays));

  await db.query(
    `INSERT INTO staff_portal_invoices (
       invoice_code, patient_user_id, patient_name, service_name, amount, amount_paid, payment_status, branch_id
     ) VALUES
       ('INV-A-1', $1, 'Alpha Scope', 'Cleaning', 1500, 500, 'partially_paid', $2),
       ('INV-B-1', $3, 'Bravo Scope', 'Filling', 2000, 0, 'pending', $4)`,
    [String(patientA), branchA, String(patientB), branchBId]
  );
  const payAllow = await request("GET", `/api/staff/patients/${recordA}/payments`, { token: tStaffA });
  assert.equal(payAllow.status, 200, JSON.stringify(payAllow.body));
  assert.equal((payAllow.body.payments || [])[0]?.serviceName, "Cleaning");
  assert.equal(Number((payAllow.body.payments || [])[0]?.amount), 1500);
  assert.equal((payAllow.body.payments || [])[0]?.paymentStatus, "partially_paid");
  const payDeny = await request("GET", `/api/staff/patients/${recordB}/payments`, { token: tStaffA });
  assert.equal(payDeny.status, 404);
  assert.equal(payDeny.body.payments, undefined);
  assert.equal(JSON.stringify(payDeny.body).includes("Bravo"), false);
  assert.equal(JSON.stringify(payDeny.body).includes("INV-B-1"), false);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const localXray = new FormData();
  localXray.append("xray", new Blob([jpeg], { type: "image/jpeg" }), "bitewing.jpg");
  const xrayUpload = await request("POST", `/api/staff/patients/${recordA}/xrays`, {
    token: tStaffA,
    form: localXray,
  });
  assert.equal(xrayUpload.status, 201, JSON.stringify(xrayUpload.body));
  assert.equal(xrayUpload.body.document?.name, "bitewing.jpg");
  const listedXrays = await request("GET", `/api/staff/patients/${recordA}/xrays`, { token: tStaffA });
  assert.equal((listedXrays.body.xrays || []).some((row) => row.name === "bitewing.jpg"), true);
  const xrayId = listedXrays.body.xrays.find((row) => row.name === "bitewing.jpg").id;
  const xrayDownload = await request("GET", `/api/staff/patients/${recordA}/xrays/${xrayId}/download`, {
    token: tStaffA,
  });
  assert.equal(xrayDownload.status, 200);
  assert.ok(Buffer.isBuffer(xrayDownload.body) && xrayDownload.body.length > 0);
  const remoteXray = new FormData();
  remoteXray.append("xray", new Blob([jpeg], { type: "image/jpeg" }), "other-branch.jpg");
  const xrayUploadDeny = await request("POST", `/api/staff/patients/${recordB}/xrays`, {
    token: tStaffA,
    form: remoteXray,
  });
  assert.equal(xrayUploadDeny.status, 404);
  const xrayDownloadDeny = await request(
    "GET",
    `/api/staff/patients/${recordB}/xrays/${xrayId}/download`,
    { token: tStaffA }
  );
  assert.equal(xrayDownloadDeny.status, 404);
  const badXray = new FormData();
  badXray.append("xray", new Blob([Buffer.from("not-an-image")], { type: "text/plain" }), "notes.txt");
  const xrayTypeDeny = await request("POST", `/api/staff/patients/${recordA}/xrays`, {
    token: tStaffA,
    form: badXray,
  });
  assert.equal(xrayTypeDeny.status, 400);

  const { applyDentalDocumentRetentionSchema } = require("../services/clinicalDocuments");
  await applyDentalDocumentRetentionSchema(db);
  const bookingDocId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const apptA = await db.query(
    `SELECT id FROM patient_portal_appointments WHERE user_id = $1 ORDER BY id LIMIT 1`,
    [String(patientA)]
  );
  await db.query(
    `INSERT INTO patient_portal_documents (
       id, user_id, document_type, original_name, stored_name, mime_type, byte_size, originating_branch_id, uploaded_by_role
     ) VALUES ($1, $2, 'medical_document', 'clearance.pdf', 'clearance.pdf', 'application/pdf', 12, $3, 'patient')`,
    [bookingDocId, String(patientA), branchA]
  );
  const staffDocs = await request("GET", `/api/staff/patients/${recordA}/dental-documents`, { token: tStaffA });
  assert.equal(staffDocs.status, 200, JSON.stringify(staffDocs.body));
  const staffNames = (staffDocs.body.documents || []).map((row) => row.filename || row.name);
  assert.equal(staffNames.includes("clearance.pdf"), true, JSON.stringify(staffDocs.body.documents));
  assert.equal(staffNames.includes("bitewing.jpg"), true, JSON.stringify(staffDocs.body.documents));
  assert.match(String(staffDocs.body.policy || ""), /subject to review after 5 years/i);
  await book(patientA, branchA, String(dentistA), "Dr. Dana Scope", "confirmed", "16:30");
  if (apptA.rows[0]?.id) {
    await db.query(`UPDATE patient_portal_appointments SET status = 'cancelled' WHERE id = $1`, [apptA.rows[0].id]);
  }
  const storedAfterClose = await db.query(`SELECT id FROM patient_portal_documents WHERE id = $1`, [bookingDocId]);
  assert.equal(storedAfterClose.rows.length, 1, "booking document must remain after the appointment is cancelled");
  const afterCancel = await request("GET", `/api/staff/patients/${recordA}/dental-documents`, { token: tStaffA });
  assert.equal(afterCancel.status, 200, JSON.stringify(afterCancel.body));
  assert.equal(
    (afterCancel.body.documents || []).some((row) => (row.filename || row.name) === "clearance.pdf"),
    true,
    JSON.stringify(afterCancel.body.documents)
  );
  const dentistDocs = await request("GET", `/api/dentist/patients/${recordA}/dental-documents`, { token: tDentA });
  assert.equal(dentistDocs.status, 200, JSON.stringify(dentistDocs.body));
  assert.equal(
    (dentistDocs.body.documents || []).some((row) => (row.filename || row.name) === "clearance.pdf"),
    true,
    JSON.stringify(dentistDocs.body)
  );
  const dentistUpload = new FormData();
  dentistUpload.append("file", new Blob([jpeg], { type: "image/jpeg" }), "pano.jpg");
  dentistUpload.append("category", "xray");
  const dentistPosted = await request("POST", `/api/dentist/patients/${recordA}/dental-documents`, {
    token: tDentA,
    form: dentistUpload,
  });
  assert.equal(dentistPosted.status, 201, JSON.stringify(dentistPosted.body));
  const staffDocsDeny = await request("GET", `/api/staff/patients/${recordB}/dental-documents`, { token: tStaffA });
  assert.equal(staffDocsDeny.status, 404);
  const tPatient = tokenFor(patientA, "patient");
  const patientBlocked = await request("GET", `/api/staff/patients/${recordA}/dental-documents`, { token: tPatient });
  assert.equal(patientBlocked.status, 403);
  const staffOnDentist = await request("GET", `/api/dentist/patients/${recordA}/dental-documents`, { token: tStaffA });
  assert.equal(staffOnDentist.status, 403);

  const treatAllow = await request("GET", `/api/staff/patients/${recordA}/treatments`, { token: tStaffA });
  assert.equal(treatAllow.status, 200, JSON.stringify(treatAllow.body));
  assert.equal((treatAllow.body.treatments || []).map((row) => row.treatment).join(), "A filling");
  const treatDeny = await request("GET", `/api/staff/patients/${recordB}/treatments`, { token: tStaffA });
  assert.equal(treatDeny.status, 404);
  assert.equal(treatDeny.body.treatments, undefined);
  assert.equal(JSON.stringify(treatDeny.body).includes("Secret B"), false);

  const addLocal = await request("POST", `/api/staff/patients/${recordA}/treatments`, {
    token: tStaffA,
    body: {
      name: "Oral Prophylaxis",
      treatmentDate: "2026-12-22",
      toothNumber: "16",
      diagnosisNotes: "Local note",
      amountCharged: 100,
    },
  });
  assert.equal(addLocal.status, 201, JSON.stringify(addLocal.body));
  assert.equal(addLocal.body.treatment?.treatment, "Oral Prophylaxis");
  const addRemote = await request("POST", `/api/staff/patients/${recordB}/treatments`, {
    token: tStaffA,
    body: { name: "Should not save", treatmentDate: "2026-12-22" },
  });
  assert.equal(addRemote.status, 404);
  assert.equal(JSON.stringify(addRemote.body).includes("Should not save"), false);
  const accessDeny = await request("POST", `/api/staff/patients/${recordA}/access-requests`, {
    token: tStaffA,
    body: { originatingBranchId: branchBId, scope: "diagnosis_notes" },
  });
  assert.equal(accessDeny.status, 403);
  const wellnessDeny = await request("PUT", `/api/staff/patients/${recordA}/wellness-assessment`, {
    token: tStaffA,
    body: { oralHealthScore: 8, assessmentDate: "2026-12-22", nextCheckup: "2027-01-22" },
  });
  assert.equal(wellnessDeny.status, 403);

  const profileUser = await addUser("patient", "profileonly@example.test", "Profile");
  const profileRecord = await recordFor(profileUser, "CR-PROF", "Profile");
  const profileList = await request("GET", "/api/staff/patients", { token: tStaffA });
  assert.equal(names(profileList.body).includes("Profile Scope"), false);
  const profileDetail = await request("GET", `/api/staff/patients/${profileRecord}`, { token: tStaffA });
  assert.equal(profileDetail.status, 404);
  assert.equal(JSON.stringify(profileDetail.body).includes("Profile"), false);

  const checkInUser = await addUser("patient", "checkinonly@example.test", "Checkin");
  const checkInRecord = await recordFor(checkInUser, "CR-CHK", "Checkin");
  await db.query(
    `INSERT INTO patient_portal_queue_entries (user_id, token, position, status, branch_id)
     VALUES ($1, 'CHK-ONLY', 1, 'checked_in', $2)`,
    [String(checkInUser), branchA]
  ).catch(async () => {
    await db.query(
      `INSERT INTO patient_portal_queue_entries (user_id, token, position, status)
       VALUES ($1, 'CHK-ONLY', 1, 'checked_in')`,
      [String(checkInUser)]
    );
  });
  const checkInList = await request("GET", "/api/staff/patients", { token: tStaffA });
  assert.equal(names(checkInList.body).includes("Checkin Scope"), false);
  const checkInDetail = await request("GET", `/api/staff/patients/${checkInRecord}`, { token: tStaffA });
  assert.equal(checkInDetail.status, 404);

  const walkInUser = await addUser("patient", "walkin@example.test", "Walker");
  const walkInRecord = await recordFor(walkInUser, "CR-WALK", "Walker");
  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id, notes
     ) VALUES (
       $1, 'walk-in', 'Walk-in Consultation', 'walk-in-desk', 'Walk-in',
       (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date, '16:00'::time, 'self_pay', 0, 'confirmed', $2,
       'Auto-created from RFID walk-in check-in.'
     )`,
    [String(walkInUser), branchA]
  );
  const walkList = await request("GET", "/api/staff/patients", { token: tStaffA });
  assert.equal(names(walkList.body).includes("Walker Scope"), false);
  const walkDetail = await request("GET", `/api/staff/patients/${walkInRecord}`, { token: tStaffA });
  assert.equal(walkDetail.status, 404);

  const queueUser = await addUser("patient", "queueonly@example.test", "Queued");
  const queueRecord = await recordFor(queueUser, "CR-QUEUE", "Queued");
  await db.query(
    `INSERT INTO patient_portal_queue_entries (user_id, token, position, status, branch_id)
     VALUES ($1, 'Q-ONLY', 99, 'waiting', $2)`,
    [String(queueUser), branchA]
  ).catch(async () => {
    await db.query(
      `INSERT INTO patient_portal_queue_entries (user_id, token, position, status)
       VALUES ($1, 'Q-ONLY', 99, 'waiting')`,
      [String(queueUser)]
    );
  });
  const queueList = await request("GET", "/api/staff/patients", { token: tStaffA });
  assert.equal(names(queueList.body).includes("Queued Scope"), false);
  const queueDetail = await request("GET", `/api/staff/patients/${queueRecord}`, { token: tStaffA });
  assert.equal(queueDetail.status, 404);

  const unassigned = await addUser("staff", "staff.none@example.test", "Una");
  const tUnassigned = tokenFor(unassigned, "staff");
  const unassignedList = await request("GET", "/api/staff/patients", { token: tUnassigned });
  assert.equal(unassignedList.status, 403);
  assert.equal(unassignedList.body.patients, undefined);

  await db.query(`UPDATE clinic_branches SET status = 'inactive' WHERE id = $1`, [branchBId]);
  const inactiveList = await request("GET", "/api/staff/patients", { token: tStaffB });
  assert.equal(inactiveList.status, 403);
  await db.query(`UPDATE clinic_branches SET status = 'active' WHERE id = $1`, [branchBId]);

  const dentAList = await request("GET", "/api/dentist/patients", {
    token: tDentA,
    headers: { "x-dentasync-branch": String(branchA) },
  });
  assert.equal(names(dentAList.body).includes("Alpha Scope"), true);
  assert.equal(names(dentAList.body).includes("Bravo Scope"), true);
  assert.equal(dentAList.body.patients.some((row) => row.lastTreatment), false);

  const dentAOnB = await request("GET", `/api/dentist/patients/${recordB}`, {
    token: tDentA,
    headers: { "x-dentasync-branch": String(branchA) },
  });
  assert.equal(dentAOnB.status, 200, JSON.stringify(dentAOnB.body));
  assert.equal(dentAOnB.body.patient.fullName, "Bravo Scope");
  assert.equal((dentAOnB.body.treatments || []).length, 0);
  assert.equal(dentAOnB.body.restrictedHistory, true);
  assert.equal(JSON.stringify(dentAOnB.body).includes("Secret B note"), false);

  const otherDentistOnA = await request("GET", `/api/dentist/patients/${recordA}`, {
    token: tDentB,
    headers: { "x-dentasync-branch": String(branchA) },
  });
  assert.equal(otherDentistOnA.status, 403);

  const dentBothOnA = await request("GET", "/api/dentist/patients", {
    token: tDentBoth,
    headers: { "x-dentasync-branch": String(branchA) },
  });
  assert.equal(names(dentBothOnA.body).includes("Alpha Scope"), true);
  assert.equal(names(dentBothOnA.body).includes("Both Scope"), true);

  const xrays = await request("GET", `/api/dentist/patients/${recordB}/xrays`, {
    token: tDentA,
    headers: { "x-dentasync-branch": String(branchA) },
  });
  assert.equal(xrays.status, 200);
  assert.equal((xrays.body.xrays || []).length, 0);

  const exportA = await request("GET", "/api/staff/export/appointments", { token: tStaffA });
  assert.equal(exportA.status, 200);
  assert.equal(String(exportA.body.raw || "").includes("Bravo"), false);

  const adminList = await request("GET", "/api/admin/clinical-records", { token: tAdmin });
  assert.equal(adminList.status, 200, JSON.stringify(adminList.body));
  const adminNames = names(adminList.body);
  assert.ok(adminNames.some((name) => name.includes("Alpha")));
  assert.ok(adminNames.some((name) => name.includes("Bravo")));
  assert.ok(adminNames.some((name) => name.includes("None")));
});
