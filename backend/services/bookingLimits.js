"use strict";

const fs = require("fs");
const path = require("path");

const MIGRATION_FILE = "069_appointment_booking_limits.sql";
const MAX_PATIENT_CANCELLATIONS = 3;
const ACTIVE_BOOKING_MESSAGE =
  "You already have an existing appointment. Please contact the clinic if you have any concerns.";
const CANCEL_LIMIT_MESSAGE =
  "You have reached the maximum number of cancellations (3). Please contact the clinic if you have any concerns.";
const TERMINAL_STATUSES = ["completed", "cancelled", "rescheduled", "no_show", "not_served"];

function bookingError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function applyAppointmentBookingLimitsSchema(db) {
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_FILE), "utf8"));
  return { file: MIGRATION_FILE };
}

async function lockPatientBooking(client, userId) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
    "patient-booking-limits",
    String(userId || ""),
  ]);
}

async function findActiveAppointment(client, userId) {
  const result = await client.query(
    `SELECT id, status, appointment_date, appointment_time
     FROM patient_portal_appointments
     WHERE user_id = $1
       AND LOWER(COALESCE(status, 'pending')) <> ALL($2::text[])
     ORDER BY appointment_date DESC, id DESC
     LIMIT 1`,
    [String(userId), TERMINAL_STATUSES]
  );
  return result.rows[0] || null;
}

async function countPatientCancellations(client, userId) {
  try {
    const result = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM patient_portal_appointments
       WHERE user_id = $1
         AND status = 'cancelled'
         AND (
           LOWER(COALESCE(cancelled_by_role, '')) = 'patient'
           OR cancellation_reason = 'patient_cancelled'
         )`,
      [String(userId)]
    );
    return Number(result.rows[0]?.count) || 0;
  } catch (error) {
    if (error?.code !== "42703") throw error;
    const fallback = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM patient_portal_appointments
       WHERE user_id = $1
         AND status = 'cancelled'
         AND cancelled_by IS NOT NULL
         AND cancelled_by::text = $1::text`,
      [String(userId)]
    );
    return Number(fallback.rows[0]?.count) || 0;
  }
}

async function summarizeForPatient(db, userId) {
  const cancellationCount = await countPatientCancellations(db, userId);
  const active = await findActiveAppointment(db, userId);
  const canCancel = cancellationCount < MAX_PATIENT_CANCELLATIONS;
  return {
    canBook: !active,
    bookBlockedMessage: active ? ACTIVE_BOOKING_MESSAGE : null,
    activeAppointmentId: active?.id || null,
    patientCancellationCount: cancellationCount,
    patientCancellationLimit: MAX_PATIENT_CANCELLATIONS,
    canCancel,
    cancelBlockedMessage: canCancel ? null : CANCEL_LIMIT_MESSAGE,
  };
}

async function assertCanBook(client, userId) {
  const active = await findActiveAppointment(client, userId);
  if (active) throw bookingError(ACTIVE_BOOKING_MESSAGE, 409);
}

async function assertCanPatientCancel(client, userId) {
  const count = await countPatientCancellations(client, userId);
  if (count >= MAX_PATIENT_CANCELLATIONS) throw bookingError(CANCEL_LIMIT_MESSAGE, 409);
}

module.exports = {
  MIGRATION_FILE,
  MAX_PATIENT_CANCELLATIONS,
  ACTIVE_BOOKING_MESSAGE,
  CANCEL_LIMIT_MESSAGE,
  TERMINAL_STATUSES,
  applyAppointmentBookingLimitsSchema,
  lockPatientBooking,
  findActiveAppointment,
  countPatientCancellations,
  summarizeForPatient,
  assertCanBook,
  assertCanPatientCancel,
};
