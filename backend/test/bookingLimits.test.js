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
const clinicSchedule = require("../services/clinicSchedule");
const bookingLimits = require("../services/bookingLimits");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const dbName = `ds_book_lim_${process.pid}_${Date.now().toString(36)}`;
const adminPool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST || "localhost",
  database: "postgres",
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT || 5432),
});
process.env.DB_NAME = dbName;

function futureMonday() {
  const date = new Date(Date.UTC(2099, 5, 7));
  while (date.getUTCDay() !== 1) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

test("one booking still leaves a time slot bookable; two fill it", () => {
  const hours = { closed: false, open: "09:00", close: "10:00" };
  const defaults = { slotMinutes: 30 };
  const one = clinicSchedule.buildSlots(hours, defaults, new Map(), new Map([["09:00", 1]]));
  assert.equal(one.find((slot) => slot.time === "09:00").bookable, true);
  const two = clinicSchedule.buildSlots(hours, defaults, new Map(), new Map([["09:00", 2]]));
  assert.equal(two.find((slot) => slot.time === "09:00").bookable, false);
  assert.equal(two.find((slot) => slot.time === "09:00").status, "booked");
});

test("patient booking limits: one active visit, three cancellations, slot capacity 2", async (t) => {
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const db = require("../db");
  db.on("error", () => {});
  const { resolveAppSecrets } = require("../lib/securityConfig");
  const { applyClinicBranchSchema } = require("../services/clinicBranches");
  const { applyBranchOperationSchema } = require("../services/branchAccess");
  const patientBranchBooking = require("../services/patientBranchBooking");
  const { createPatientPortalRouter } = require("../routes/patientPortal");
  const { authenticateToken } = require("../middleware/authMiddleware");

  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) await db.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await adminPool.end();
  });

  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "000_create_users.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "002_create_patient_portal.sql"), "utf8"));
  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_portal_settings (setting_key TEXT PRIMARY KEY, setting_value JSONB);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS admin_portal_dentist_profiles (
      user_id TEXT PRIMARY KEY,
      specialization TEXT,
      schedule_notes TEXT,
      catalog_dentist_id TEXT
    );
    CREATE TABLE IF NOT EXISTS clinic_patient_treatments (
      id BIGSERIAL PRIMARY KEY,
      clinical_record_id BIGINT,
      treatment TEXT
    );
    CREATE TABLE IF NOT EXISTS clinic_daily_queue_counters (
      clinic_date DATE NOT NULL,
      prefix TEXT NOT NULL,
      last_sequence INTEGER NOT NULL,
      PRIMARY KEY (clinic_date, prefix)
    );
  `);
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "031_clinic_schedule.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "042_appointment_lifecycle.sql"), "utf8"));
  await applyClinicBranchSchema(db);
  await applyBranchOperationSchema(db);
  await patientBranchBooking.applyPatientBranchBookingSchema(db);
  await bookingLimits.applyAppointmentBookingLimitsSchema(db);

  const main = await db.query(`SELECT id FROM clinic_branches WHERE is_main`);
  const branchId = main.rows[0].id;
  const day = futureMonday();
  await db.query(
    `INSERT INTO clinic_schedule_days (branch_id, schedule_date, mode, open_time, close_time)
     VALUES ($1, $2::date, 'custom', '09:00', '10:00')
     ON CONFLICT (branch_id, schedule_date) DO UPDATE SET mode = 'custom', open_time = '09:00', close_time = '10:00'`,
    [branchId, day]
  );

  async function addUser(role, email, phone, first) {
    const result = await db.query(
      `INSERT INTO users (first_name, last_name, email, phone, password_hash, role, is_verified, status)
       VALUES ($1, 'Limits', $2, $3, 'synthetic-hash', $4, TRUE, 'Active')
       RETURNING id`,
      [first, email, phone, role]
    );
    return result.rows[0].id;
  }
  const patientId = await addUser("patient", "lim.pat@example.test", "09170004001", "Lia");
  const otherA = await addUser("patient", "lim.a@example.test", "09170004002", "Ara");
  const otherB = await addUser("patient", "lim.b@example.test", "09170004003", "Ben");
  const otherC = await addUser("patient", "lim.c@example.test", "09170004004", "Cam");
  const dentistA = await addUser("dentist", "lim.d1@example.test", "09170004005", "Dana");
  const dentistB = await addUser("dentist", "lim.d2@example.test", "09170004006", "Drew");
  await db.query(
    `INSERT INTO admin_portal_dentist_profiles (user_id, catalog_dentist_id) VALUES ($1, 'dr-dana-lim'), ($2, 'dr-drew-lim')`,
    [String(dentistA), String(dentistB)]
  );
  await db.query(
    `INSERT INTO clinic_branch_assignments (user_id, branch_id) VALUES ($1, $3), ($2, $3)`,
    [dentistA, dentistB, branchId]
  );

  const app = express();
  app.use(express.json());
  app.use(
    "/api/patient",
    createPatientPortalRouter({
      db,
      authenticateToken,
      notifyStaff: async () => {},
      notifyAdmin: async () => {},
      notifyDentist: async () => {},
    })
  );
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { jwtSecret } = resolveAppSecrets(process.env);
  const tokenFor = (id) => jwt.sign({ id: String(id), role: "patient" }, jwtSecret, { expiresIn: "1h" });
  async function request(method, urlPath, { token, body } = {}) {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  }

  const patientToken = tokenFor(patientId);
  async function book(token, time) {
    return request("POST", "/api/patient/appointments", {
      token,
      body: {
        serviceId: "cleaning",
        appointmentDate: day,
        appointmentTime: time,
        coverageType: "self_pay",
        branchId,
      },
    });
  }

  const first = await book(patientToken, "09:00");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await book(patientToken, "09:30");
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.message, bookingLimits.ACTIVE_BOOKING_MESSAGE);
  const listed = await request("GET", "/api/patient/appointments", { token: patientToken });
  assert.equal(listed.body.bookingLimits.canBook, false);
  assert.equal(listed.body.bookingLimits.bookBlockedMessage, bookingLimits.ACTIVE_BOOKING_MESSAGE);

  for (let index = 0; index < 3; index += 1) {
    const open = await request("GET", "/api/patient/appointments", { token: patientToken });
    const active = (open.body.appointments || []).find((row) => row.status === "pending" || row.status === "confirmed");
    assert.ok(active, `expected an active appointment before cancel ${index + 1}`);
    const cancelled = await request("PATCH", `/api/patient/appointments/${active.id}/cancel`, {
      token: patientToken,
      body: { reason: "patient_cancelled" },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    if (index < 2) {
      const again = await book(patientToken, index === 0 ? "09:30" : "09:00");
      assert.equal(again.status, 201, JSON.stringify(again.body));
    }
  }
  const afterThree = await request("GET", "/api/patient/appointments", { token: patientToken });
  assert.equal(afterThree.body.bookingLimits.patientCancellationCount, 3);
  assert.equal(afterThree.body.bookingLimits.canCancel, false);
  const leftover = (afterThree.body.appointments || []).find((row) =>
    ["pending", "confirmed"].includes(String(row.status))
  );
  if (leftover) {
    const blockedCancel = await request("PATCH", `/api/patient/appointments/${leftover.id}/cancel`, {
      token: patientToken,
      body: { reason: "patient_cancelled" },
    });
    assert.equal(blockedCancel.status, 409, JSON.stringify(blockedCancel.body));
    assert.equal(blockedCancel.body.message, bookingLimits.CANCEL_LIMIT_MESSAGE);
  } else {
    const extra = await book(patientToken, "09:30");
    assert.equal(extra.status, 201, JSON.stringify(extra.body));
    const blockedCancel = await request("PATCH", `/api/patient/appointments/${extra.body.appointment.id}/cancel`, {
      token: patientToken,
      body: { reason: "patient_cancelled" },
    });
    assert.equal(blockedCancel.status, 409, JSON.stringify(blockedCancel.body));
    assert.equal(blockedCancel.body.message, bookingLimits.CANCEL_LIMIT_MESSAGE);
  }

  await db.query(`DELETE FROM patient_portal_appointments WHERE appointment_date = $1::date`, [day]);
  const slotA = await book(tokenFor(otherA), "09:00");
  const slotB = await book(tokenFor(otherB), "09:00");
  const slotC = await book(tokenFor(otherC), "09:00");
  const slotStatuses = [slotA.status, slotB.status, slotC.status].sort();
  assert.deepEqual(slotStatuses, [201, 201, 409], JSON.stringify([slotA.body, slotB.body, slotC.body]));
  const full = [slotA, slotB, slotC].find((row) => row.status === 409);
  assert.match(String(full.body.message || ""), /fully booked/i);
  const availability = await request(
    "GET",
    `/api/patient/availability?date=${day}&branchId=${branchId}`,
    { token: tokenFor(otherC) }
  );
  assert.equal(availability.status, 200);
  const nine = (availability.body.slots || []).find((slot) => slot.time === "09:00");
  assert.equal(nine.bookable, false);
  assert.equal(nine.bookedCount, 2);
  assert.equal(availability.body.slotCapacity, 2);
});
