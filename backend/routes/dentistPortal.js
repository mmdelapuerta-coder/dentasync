"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const express = require("express");
const medicalDocuments = require("../services/medicalDocuments");
const { resolveStoredDocument } = require("../services/clinicUploadBlobs");
const clinicalPatients = require("../services/clinicalPatients");
const branchAccess = require("../services/branchAccess");
const { visibleNotificationSql } = require("../services/branchNotificationScope");
const dentalWellness = require("../services/dentalWellness");
const dentalChartSync = require("../services/dentalChartSync");
const patientData = require("../services/patientData");
const { writeAdminAudit } = require("../services/adminAudit");
const recordAccess = require("../services/recordAccess");
const { attachDentalAuthorizationRoutes } = require("./dentalAuthorization");
const { attachPrescriptionRoutes } = require("./prescriptions");
const { attachClinicalDocumentRoutes } = require("./clinicalDocumentRoutes");
const { insertPatientNotification } = require("../services/patientPortalNotifications");
const {
  getServiceDurationMinutes,
} = require("../services/waitTime");
const { withSavepoint } = require("../services/postgresTxn");
const {
  safeRecalculateQueueWaitEstimates,
  staffWaitEstimate,
  waitEstimateFromRow,
} = require("../services/queueWaitPrediction");
const {
  markQueueServingStarted,
  recordTreatmentComplete,
  recordTreatmentStart,
} = require("../services/treatmentDuration");
const dashboardOps = require("../services/dashboardOps");
const { isClosedDayQueueStatus, isReviewableQueueStatus } = require("../services/queueStatuses");
const { finalizeNeedsReviewVisit } = require("../services/queueDayClosure");
const { recordQueueStatusEvent, previousStatusLabel } = require("../services/queueStatusHistory");
const appointmentBookingServices = require("../services/appointmentBookingServices");
const appointmentLifecycle = require("../services/appointmentLifecycle");

const QUEUE_STATUS_MAP = {
  checked_in: "checked_in",
  waiting: "waiting",
  preparing: "preparing",
  called: "preparing",
  in_treatment: "dentist",
  in_chair: "dentist",
  dentist: "dentist",
  completed: "completed",
  cancelled: "cancelled",
  no_show: "no_show",
};

function stringValue(value, maxLength = 500) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function normalizeEmail(value) {
  const email = stringValue(value, 254)?.toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function normalizePhone(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const digits = String(value).replace(/\D/g, "");
  if (!digits) {
    return null;
  }
  return /^0\d{10}$/.test(digits) ? `63${digits.slice(1)}` : digits;
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function numericId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function count(row, key = "count") {
  return Number.parseInt(row?.[key] || "0", 10);
}

/** Shared shape for treatment-history responses (create, update, delete). */
function serializeDentistTreatment(row) {
  return {
    id: row.id,
    name: row.treatment,
    treatment: row.treatment,
    dentist: row.dentistName,
    date: row.treatmentDate,
    treatmentDate: row.treatmentDate,
    status: row.status,
    notes: "",
    diagnosis: row.diagnosis || row.diagnosisNotes || "",
    diagnosisNotes: row.diagnosisNotes || row.diagnosis || "",
    durationMinutes: row.durationMinutes,
    toothNumber: row.toothNumber,
    procedureDetails: row.procedureDetails,
    ...patientData.paymentSummary(row.amountCharged, row.amountPaid),
    appointmentId: row.appointmentId,
    queueEntryId: row.queueEntryId || null,
    visitSequence: row.visitSequence || null,
    startedAt: row.startedAt || null,
    completedAt: row.completedAt || null,
  };
}

const QUEUE_PROCEDURE_STATUSES = new Set(["checked_in", "waiting", "preparing", "called", "dentist"]);

async function saveVisitProcedureRows(client, {
  queue,
  clinicalRecordId,
  dentist,
  dentistName,
  procedureBodies,
  plannedOnly = false,
  originatingBranchId = null,
}) {
  const created = [];
  if (!Array.isArray(procedureBodies) || !procedureBodies.length) return created;

  const existing = await clinicalPatients.listTreatmentsForVisit(client, {
    queueEntryId: queue.id,
    appointmentId: queue.appointment_id || null,
  });
  let hasInProgress = existing.some((item) => String(item.status || "").toLowerCase() === "in_progress");
  let visitSequence = await clinicalPatients.nextVisitSequence(client, queue.id);
  const queueIsServing = String(queue.status || "").toLowerCase() === "dentist";

  for (const body of procedureBodies) {
    const name = stringValue(body?.treatment || body?.name || body?.procedureName, 200);
    if (!name) {
      const error = new Error("Select a treatment type for every procedure.");
      error.status = 400;
      throw error;
    }
    const durationMinutes = Number.parseInt(body?.durationMinutes, 10);
    const hasDuration = Number.isSafeInteger(durationMinutes) && durationMinutes > 0;
    const forcePlanned = plannedOnly || hasInProgress || !queueIsServing;
    const status = forcePlanned ? "planned" : "in_progress";
    const row = await clinicalPatients.addClinicalTreatment(
      client,
      clinicalRecordId,
      {
        treatment: name,
        procedureDetails: stringValue(body?.procedureType, 80)
          ? `Procedure type: ${stringValue(body?.procedureType, 80)}`
          : stringValue(body?.procedureDetails, 2000),
        toothNumber: body?.toothNumber || body?.affectedTooth || body?.affectedTeeth,
        durationMinutes: hasDuration ? durationMinutes : null,
        amountCharged: body?.amountCharged ?? body?.price ?? body?.cost ?? 0,
        amountPaid: 0,
        treatmentDate: body?.treatmentDate,
        status,
        notes: stringValue(body?.notes || body?.diagnosisNotes || body?.diagnosis, 2000),
        diagnosisNotes: stringValue(body?.diagnosisNotes || body?.diagnosis || body?.notes, 2000),
        dentistName,
        originatingBranchId,
        appointmentId: queue.appointment_id || null,
        queueEntryId: queue.id,
        visitSequence,
      },
      { id: dentist.id, role: "dentist" }
    );
    created.push(row);
    visitSequence += 1;
    if (status === "in_progress") hasInProgress = true;

    if (hasDuration) {
      const durationServiceId = `procedure-${name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80) || "custom"}`;
      await client
        .query(
          `INSERT INTO clinic_service_durations (service_id, service_name, default_duration_minutes, updated_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (service_id) DO UPDATE SET
             service_name = EXCLUDED.service_name,
             default_duration_minutes = EXCLUDED.default_duration_minutes,
             updated_at = CURRENT_TIMESTAMP`,
          [durationServiceId, name, durationMinutes]
        )
        .catch((error) => {
          if (error?.code !== "42P01") throw error;
        });
    }
  }
  return created;
}

function procedureBodiesFromRequest(req) {
  if (Array.isArray(req.body?.procedures)) return req.body.procedures;
  const name =
    stringValue(req.body?.procedureName || req.body?.treatment || req.body?.name, 200) ||
    stringValue(req.body?.procedureType, 80);
  return name ? [req.body] : [];
}

async function listClinicalRecordIdsByUserIds(db, userIds) {
  const ids = [...new Set((userIds || []).map((value) => String(value || "").trim()).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  try {
    const result = await db.query(
      `SELECT DISTINCT ON (linked_user_id) linked_user_id, id, record_code
       FROM clinic_patient_records
       WHERE linked_user_id = ANY($1::text[])
         AND COALESCE(is_archived, FALSE) = FALSE
       ORDER BY linked_user_id, updated_at DESC, id DESC`,
      [ids]
    );
    for (const row of result.rows) {
      map.set(String(row.linked_user_id), {
        id: Number(row.id),
        recordCode: row.record_code || null,
      });
    }
  } catch (error) {
    if (error?.code !== "42P01" && error?.code !== "42703") throw error;
  }
  return map;
}

function auditDentistTreatment(db, req, action, recordId, row, detail) {
  writeAdminAudit(db, {
    actorId: String(req.dentist.id),
    actorName: `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim(),
    actorRole: "dentist",
    action,
    targetType: "clinical_treatment",
    targetId: row?.id ? String(row.id) : null,
    targetLabel: row?.treatment || null,
    result: "success",
    detail: `Patient record ${recordId}. ${detail}`.trim(),
    ipAddress: req.ip || null,
  }).catch(() => {});
}

function displayQueueStatus(status) {
  if (status === "dentist") return "in_chair";
  if (status === "preparing") return "called";
  return status;
}

function clinicTimezone() {
  return process.env.CLINIC_TIMEZONE || "Asia/Manila";
}

/** Same clinic-local "today" used by RFID check-in. */
function clinicTodayQueueSql(alias = "queue") {
  const tz = clinicTimezone().replace(/'/g, "''");
  return `(${alias}.checked_in_at AT TIME ZONE '${tz}')::date = (CURRENT_TIMESTAMP AT TIME ZONE '${tz}')::date`;
}

function clinicDateFromInstant(value) {
  if (!value) return null;
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return null;
  return instant.toLocaleDateString("en-CA", { timeZone: clinicTimezone() });
}

function isOptionalQueueSchemaError(error) {
  const text = `${error?.message || ""} ${error?.column || ""}`.toLowerCase();
  if (error?.code === "42P01" && /clinic_branches/.test(text)) return true;
  if (error?.code !== "42703") return false;
  return [
    "wait_estimate_",
    "serving_started_at",
    "closure_from_status",
    "called_at",
    "branch_name",
    "visit_date",
  ].some((token) => text.includes(token));
}

function dentistQueueSetupFailure(error) {
  const text = String(error?.message || "");
  if (error?.code === "42P01" && /patient_portal_queue_entries|patient_portal_appointments/i.test(text)) {
    return {
      setupRequired: true,
      code: "QUEUE_SCHEMA_MISSING",
      migration: "002_create_patient_portal.sql",
      message:
        "Patient queue tables are missing. Apply backend/migrations/002_create_patient_portal.sql before using Dentist Patient Queue.",
    };
  }
  if (error?.code === "42703" && /branch_id/i.test(text)) {
    return {
      setupRequired: true,
      code: "QUEUE_BRANCH_SCHEMA_MISSING",
      migration: "clinic branch schema (052) and patient branch booking (054)",
      message:
        "Queue branch columns are missing. Apply the clinic branch and patient branch-booking migrations before using Dentist Patient Queue. Branch isolation cannot be skipped.",
    };
  }
  return null;
}

async function queryAssignedDentistQueue(db, { scope, dateFilter, statusFilter, needsReviewTab, includeOptional }) {
  const tz = clinicTimezone().replace(/'/g, "''");
  const optionalSelect = includeOptional
    ? `queue.wait_estimate_min_minutes,
           queue.wait_estimate_max_minutes,
           queue.wait_estimate_duration_minutes,
           queue.wait_estimate_call_start,
           queue.wait_estimate_call_end,
           queue.wait_estimate_method,
           queue.wait_estimate_at,
           queue.serving_started_at,
           queue.closure_from_status,
           queue.branch_id,
           (queue.checked_in_at AT TIME ZONE '${tz}')::date AS visit_date,
           branch.name AS branch_name,`
    : "";
  const branchJoin = includeOptional
    ? "LEFT JOIN clinic_branches AS branch ON branch.id = queue.branch_id"
    : "";
  return db.query(
    `SELECT
           ${optionalSelect}
           queue.id,
           queue.token,
           queue.position,
           queue.status,
           queue.estimated_wait_minutes,
           queue.checked_in_at,
           queue.appointment_id,
           queue.user_id,
           appointment.service_name,
           appointment.notes,
           appointment.dentist_id,
           appointment.dentist_name,
           appointment.appointment_date,
           appointment.appointment_time,
           patient.id AS patient_id,
           patient.id::text AS clinic_patient_id,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
           patient.phone AS patient_phone
         FROM patient_portal_queue_entries AS queue
         JOIN patient_portal_appointments AS appointment
           ON appointment.id = queue.appointment_id
         JOIN users AS patient ON patient.id::text = queue.user_id
         ${branchJoin}
         WHERE ${scope.sql}
           AND ${dateFilter}
           AND ${statusFilter}
         ORDER BY ${
           needsReviewTab
             ? "queue.checked_in_at ASC, queue.id ASC"
             : require("../services/branchCheckIn").QUEUE_ORDER_SQL
         }`,
    scope.params
  );
}

function ageFromDob(value) {
  if (!value) return null;
  const dob = new Date(value);
  if (Number.isNaN(dob.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

function recordedQueueDurationMinutes(row) {
  const fromProcedures = (row.procedures || []).reduce((sum, procedure) => {
    const status = String(procedure.status || "").toLowerCase();
    if (["completed", "cancelled", "canceled", "removed", "deleted", "void"].includes(status)) {
      return sum;
    }
    const minutes = Number(procedure.durationMinutes ?? procedure.duration_minutes);
    return Number.isFinite(minutes) && minutes > 0 ? sum + minutes : sum;
  }, 0);
  if (fromProcedures > 0) return fromProcedures;
  if (row.wait_estimate_duration_minutes != null && Number(row.wait_estimate_duration_minutes) > 0) {
    return Number(row.wait_estimate_duration_minutes);
  }
  return null;
}

function mapQueueEntry(row) {
  const status = displayQueueStatus(row.status);
  const waitMinutes = Number(row.estimated_wait_minutes || 0);
  const durationMinutes = recordedQueueDurationMinutes(row);
  return {
    id: row.id,
    token: row.token,
    sequence: row.position,
    patientId: row.patient_id,
    patientName: row.patient_name || "Patient",
    patientPhone: row.patient_phone || null,
    procedure: row.service_name || "Dental visit",
    visitType: appointmentLifecycle.visitTypeFromAppointment(row),
    visitTypeLabel: appointmentLifecycle.visitTypeLabel(appointmentLifecycle.visitTypeFromAppointment(row)),
    dentistId: row.dentist_id || null,
    dentist: row.dentist_name || "Unassigned",
    appointmentId: row.appointment_id || null,
    appointmentDate: row.appointment_date || null,
    appointmentTime: row.appointment_time || null,
    status,
    waitMinutes,
    durationMinutes,
    estimatedDurationMinutes: durationMinutes,
    waitEstimate: staffWaitEstimate(waitEstimateFromRow(row)),
    checkedInAt: row.checked_in_at || null,
    servingStartedAt: row.serving_started_at || null,
    recordCode: row.record_code || row.recordCode || null,
    procedures: (row.procedures || []).map((procedure) => ({
      id: procedure.id,
      name: procedure.treatment || procedure.name,
      treatment: procedure.treatment || procedure.name,
      status: procedure.status,
      toothNumber: procedure.toothNumber || null,
      diagnosis: procedure.diagnosis || procedure.diagnosisNotes || null,
      durationMinutes: procedure.durationMinutes,
      amountCharged: procedure.amountCharged ?? 0,
      visitSequence: procedure.visitSequence,
      clinicalRecordId: procedure.clinicalRecordId || null,
    })),
    clinicalRecordId:
      (row.procedures || []).map((procedure) => procedure.clinicalRecordId).find(Boolean) ||
      row.clinical_record_id ||
      null,
    visitDate: row.visit_date
      ? String(row.visit_date).slice(0, 10)
      : clinicDateFromInstant(row.checked_in_at),
    branchName: row.branch_name || null,
    previousStatus: row.closure_from_status || null,
    previousStatusLabel: previousStatusLabel(row.closure_from_status || row.status),
    clinicPatientId: row.clinic_patient_id || row.patient_id || null,
    currentProcedure: (() => {
      const list = row.procedures || [];
      const raw =
        list.find((procedure) => String(procedure.status || "").toLowerCase() === "in_progress") ||
        list.find((procedure) =>
          ["planned", "pending"].includes(String(procedure.status || "").toLowerCase())
        ) ||
        null;
      if (!raw) return null;
      return {
        id: raw.id,
        name: raw.treatment || raw.name,
        treatment: raw.treatment || raw.name,
        status: raw.status,
        toothNumber: raw.toothNumber || null,
      };
    })(),
  };
}

function mapAppointment(row) {
  return {
    id: row.id,
    patientId: row.user_id,
    patientName: row.patient_name || "Patient",
    patientPhone: row.patient_phone || null,
    treatment: row.service_name,
    services: row.services || [],
    durationMinutes: Number(row.duration_minutes) || null,
    dentistId: row.dentist_id,
    dentist: row.dentist_name,
    date: row.appointment_date,
    time: row.appointment_time,
    location: row.clinic_location,
    status: row.status,
    notes: row.notes || "",
    createdAt: row.created_at,
    visitType: appointmentLifecycle.visitTypeFromAppointment(row),
    visitTypeLabel: appointmentLifecycle.visitTypeLabel(appointmentLifecycle.visitTypeFromAppointment(row)),
  };
}

function mapPatient(row) {
  const age = ageFromDob(row.date_of_birth);
  return {
    id: row.id,
    profileCode: `PT-${String(row.id).replace(/\D/g, "").slice(-3).padStart(3, "0") || String(row.id).slice(-3)}`,
    firstName: row.first_name || "",
    lastName: row.last_name || "",
    fullName: row.patient_name || `${row.first_name || ""} ${row.last_name || ""}`.trim(),
    email: row.email || "",
    phone: row.phone || "",
    age,
    sex: row.gender || null,
    ageSex:
      age !== null || row.gender
        ? `${age !== null ? `${age} yrs` : "—"}${row.gender ? ` / ${row.gender}` : ""}`
        : "—",
    lastTreatment: row.last_treatment || row.last_visit || null,
    status: (row.account_status || "active").toLowerCase(),
  };
}

async function notifyPatient(client, payload) {
  try {
    await insertPatientNotification(client, payload);
  } catch (error) {
    if (error.code !== "42P01") {
      throw error;
    }
  }
}

function dentistScopeClause(alias, dentist, branchId = null) {
  const catalogId = stringValue(dentist.catalog_dentist_id, 80);
  let scope;
  if (catalogId) {
    scope = {
      sql: `${alias}.dentist_id = $1`,
      params: [catalogId],
    };
  } else {
    const fullName = `${dentist.first_name || ""} ${dentist.last_name || ""}`.trim();
    const displayName = fullName ? `Dr. ${fullName}` : null;
    if (displayName) {
      scope = {
        sql: `(${alias}.dentist_id = $1 OR LOWER(${alias}.dentist_name) = LOWER($2) OR LOWER(${alias}.dentist_name) = LOWER($3))`,
        params: [String(dentist.id), displayName, fullName],
      };
    } else {
      scope = {
        sql: `${alias}.dentist_id = $1`,
        params: [String(dentist.id)],
      };
    }
  }
  if (!branchId) return scope;
  scope.params.push(branchId);
  scope.sql += ` AND ${alias}.branch_id = $${scope.params.length}`;
  return scope;
}

async function repairOrphanWalkInQueueForDentist(db, dentist, branchId = null) {
  const catalogId = stringValue(dentist.catalog_dentist_id, 80);
  if (!catalogId || !branchId) return;
  const fullName = `${dentist.first_name || ""} ${dentist.last_name || ""}`.trim();
  const dentistName = fullName ? `Dr. ${fullName}` : catalogId;
  const tz = clinicTimezone();
  try {
    await db.query(
      `UPDATE patient_portal_appointments AS appointment
       SET dentist_id = $1,
           dentist_name = CASE
             WHEN appointment.dentist_name IS NULL OR BTRIM(appointment.dentist_name) = '' OR appointment.dentist_name = 'Clinic Walk-in'
               THEN $2
             ELSE appointment.dentist_name
           END,
           updated_at = CURRENT_TIMESTAMP
       FROM patient_portal_queue_entries AS queue
       WHERE queue.appointment_id = appointment.id
         AND (queue.checked_in_at AT TIME ZONE $3)::date = (CURRENT_TIMESTAMP AT TIME ZONE $3)::date
         AND queue.status IN ('checked_in', 'waiting', 'preparing', 'dentist')
         AND appointment.dentist_id LIKE 'walk-in-%'
         AND queue.branch_id = $4`,
      [catalogId, dentistName, tz, branchId]
    );
  } catch (error) {
    console.warn("Walk-in queue dentist repair skipped:", error.message);
  }
}

let padCredentialsReady = null;

async function ensureDentistPadCredentials(database) {
  if (!padCredentialsReady) {
    const sqlPath = path.join(__dirname, "..", "migrations", "046_dentist_pad_credentials.sql");
    const sql = fs.readFileSync(sqlPath, "utf8");
    padCredentialsReady = Promise.resolve(database.query(sql))
      .then(() => true)
      .catch((error) => {
        padCredentialsReady = null;
        if (error?.code === "42P01" || error?.code === "42703" || !error?.code) {
          return false;
        }
        throw error;
      });
  }
  await padCredentialsReady;
}

function requireDentistAccount(db) {
  return async (req, res, next) => {
    const tokenUserId = req.user?.id;
    if (!tokenUserId) {
      return res.status(401).json({ message: "A valid dentist session is required." });
    }

    try {
      try {
        await ensureDentistPadCredentials(db);
      } catch (schemaError) {
        console.warn("Dentist pad credential schema apply skipped:", schemaError.message);
      }
      let result;
      try {
        result = await db.query(
          `SELECT
             account.id,
             account.first_name,
             account.last_name,
             account.email,
             account.phone,
             account.role,
             account.status,
             account.is_verified,
             account.created_at,
             profile.specialization,
             profile.schedule_notes,
             profile.catalog_dentist_id,
             profile.license_number,
             profile.ptr_number,
             profile.professional_designation,
             profile.license_verified
           FROM users AS account
           LEFT JOIN admin_portal_dentist_profiles AS profile
             ON profile.user_id = account.id::text
           WHERE account.id = $1
             AND LOWER(account.role) = 'dentist'
             AND account.is_verified = TRUE
             AND COALESCE(account.is_archived, FALSE) = FALSE
             AND LOWER(COALESCE(account.status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')
           LIMIT 1`,
          [String(tokenUserId)]
        );
      } catch (error) {
        if (error?.code !== "42703") throw error;
        result = await db.query(
          `SELECT
             account.id,
             account.first_name,
             account.last_name,
             account.email,
             account.phone,
             account.role,
             account.status,
             account.is_verified,
             account.created_at,
             profile.specialization,
             profile.schedule_notes,
             profile.catalog_dentist_id
           FROM users AS account
           LEFT JOIN admin_portal_dentist_profiles AS profile
             ON profile.user_id = account.id::text
           WHERE account.id = $1
             AND LOWER(account.role) = 'dentist'
             AND account.is_verified = TRUE
             AND COALESCE(account.is_archived, FALSE) = FALSE
             AND LOWER(COALESCE(account.status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')
           LIMIT 1`,
          [String(tokenUserId)]
        );
      }

      if (!result.rows.length) {
        return res.status(403).json({
          message: "This dashboard is available to active dentist accounts only.",
        });
      }

      // Database role is the authorization source of truth; never trust JWT role alone.
      req.dentist = result.rows[0];
      req.dentist.can_approve_cross_branch_access = false;
      try {
        const flag = await db.query(
          `SELECT can_approve_cross_branch_access
           FROM admin_portal_dentist_profiles
           WHERE user_id = $1`,
          [String(req.dentist.id)]
        );
        req.dentist.can_approve_cross_branch_access = flag.rows[0]?.can_approve_cross_branch_access === true;
      } catch {
        req.dentist.can_approve_cross_branch_access = false;
      }
      return next();
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({
          message: "Dentist portal tables are not available. Run the dentist portal migration.",
        });
      }
      console.error("Dentist authorization error:", error.message);
      return res.status(500).json({ message: "Unable to validate dentist access." });
    }
  };
}

function createDentistPortalRouter({
  db,
  authenticateToken,
  clinicSms = null,
  notifyDentist = async () => {},
  notifyStaff = async () => {},
  uploadDirectory = path.join(process.cwd(), "uploads", "patient-portal"),
}) {
  const router = express.Router();

  function scheduleApproachingQueueSms(branchId) {
    if (!clinicSms?.processApproachingQueueSms) return;
    Promise.resolve(clinicSms.processApproachingQueueSms({ branchId: branchId || null })).catch((error) =>
      console.warn("Approaching-turn SMS check failed:", error.message)
    );
  }

  function sendAccessError(res, error, fallback) {
    if (error?.status) {
      return res.status(error.status).json({
        message: error.message,
        code: error.code,
        patient: error.patient,
      });
    }
    if (clinicalPatients.isMissingRelation(error)) {
      return res.status(503).json({
        message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
      });
    }
    console.error(fallback, error.message);
    return res.status(500).json({ message: fallback });
  }

  async function openPatientChart(req, recordId) {
    const detail = await clinicalPatients.getClinicalRecord(db, recordId);
    if (!detail || detail.record.archived) {
      const error = new Error("Patient record not found.");
      error.status = 404;
      throw error;
    }
    const activeBranchId = req.branchAccess?.activeBranch?.id || null;
    if (!activeBranchId && !req.branchAccess?.legacy) {
      const error = new Error("Choose a clinic branch to open Patient Records.");
      error.status = 403;
      throw error;
    }
    if (activeBranchId) {
      const assigned = await recordAccess.dentistAssignedToBranch(db, req.dentist, activeBranchId);
      if (!assigned) {
        throw recordAccess.denyNoRelationship(detail.record, { includeIdentity: true });
      }
    }
    const relationship = await recordAccess.qualifyingRelationship(db, req.dentist, detail.record, {
      branchId: activeBranchId,
    });
    const grants = await recordAccess.activeGrants(db, req.dentist.id, detail.record.id);
    const encounterBranchIds = activeBranchId
      ? [String(activeBranchId)]
      : relationship.branchIds;
    return {
      detail,
      access: {
        encounterBranchIds,
        grants,
        localRelationship: relationship.allowed,
      },
    };
  }

  async function visibleWellness(db, detail, access) {
    let branchId = null;
    try {
      const row = await db.query(
        `SELECT originating_branch_id FROM dental_wellness_assessments WHERE clinical_record_id = $1`,
        [detail.record.id]
      );
      branchId = row.rows[0]?.originating_branch_id ?? null;
    } catch (error) {
      if (error.code !== "42P01" && error.code !== "42703") throw error;
    }
    if (
      !recordAccess.restrictedAllowed({
        originatingBranchId: branchId,
        encounterBranchIds: access.encounterBranchIds,
        grants: access.grants,
        scope: "wellness",
      })
    ) {
      return { restricted: true, hasAssessment: false };
    }
    return dentalWellness.getWellnessForClinicalRecord(db, detail.record, detail.treatments);
  }

  function visibleDocuments(rows, access, scope) {
    return rows.filter((row) =>
      recordAccess.restrictedAllowed({
        originatingBranchId: row.originating_branch_id,
        encounterBranchIds: access.encounterBranchIds,
        grants: access.grants,
        scope,
      })
    );
  }
  router.use(authenticateToken, requireDentistAccount(db), branchAccess.attachBranchAccess(db, "dentist"));

  router.get("/branch-context", (req, res) => {
    res.json(branchAccess.publicContext(req.branchAccess));
  });
  void notifyDentist;
  attachDentalAuthorizationRoutes(router, { db, role: "dentist" });
  attachPrescriptionRoutes(router, { db, role: "dentist", notifyStaff });
  attachClinicalDocumentRoutes(router, {
    db,
    uploadDirectory,
    notifyStaff,
    openRecord: async (req, recordId) => {
      const opened = await openPatientChart(req, recordId);
      const name = `${req.dentist?.first_name || ""} ${req.dentist?.last_name || ""}`.trim() || "Dentist";
      return {
        ...opened,
        branchId: req.branchAccess?.activeBranch?.id || null,
        actor: { id: req.dentist.id, name, role: "dentist" },
      };
    },
    filterDocuments: (rows, opened) =>
      (rows || []).filter((row) => {
        if (row.originating_branch_id == null || row.originating_branch_id === "") return true;
        return recordAccess.restrictedAllowed({
          originatingBranchId: row.originating_branch_id,
          encounterBranchIds: opened.access?.encounterBranchIds,
          grants: opened.access?.grants,
          scope: row.document_type === "xray" ? "xrays" : "medical_documents",
        });
      }),
  });

  router.get("/dashboard", async (req, res) => {
    if (!req.branchAccess?.activeBranch && !req.branchAccess?.legacy) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        date: new Date().toISOString(),
        dentist: {
          id: req.dentist.id,
          fullName: `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim(),
          specialization: req.dentist.specialization || "Dental Specialist",
        },
        metrics: {
          todaysTarget: 0,
          bookedToday: 0,
          remainingQueue: 0,
          checkedIn: 0,
          waiting: 0,
          inTreatment: 0,
          completedToday: 0,
          noShowToday: 0,
          unreadNotifications: 0,
        },
        nextPatient: null,
        schedulePreview: [],
      });
    }
    const scope = dentistScopeClause("appointment", req.dentist, req.branchAccess.activeBranch?.id);
    try {
      const [floor, schedulePreview, nextResult, unreadResult] = await Promise.all([
        dashboardOps.loadFloorMetrics(db, { dentistScope: scope }),
        dashboardOps.loadSchedulePreview(db, { dentistScope: scope }),
        db.query(
          `SELECT
             queue.id,
             queue.token,
             queue.position,
             queue.status,
             queue.estimated_wait_minutes,
             queue.wait_estimate_min_minutes,
             queue.wait_estimate_max_minutes,
             queue.wait_estimate_duration_minutes,
             queue.wait_estimate_call_start,
             queue.wait_estimate_call_end,
             queue.wait_estimate_method,
             queue.wait_estimate_at,
             queue.serving_started_at,
             queue.checked_in_at,
             queue.appointment_id,
             appointment.service_name,
             appointment.notes,
             appointment.dentist_id,
             appointment.dentist_name,
             appointment.appointment_date,
             appointment.appointment_time,
             patient.id AS patient_id,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone
           FROM patient_portal_queue_entries AS queue
           JOIN patient_portal_appointments AS appointment
             ON appointment.id = queue.appointment_id
           JOIN users AS patient ON patient.id::text = queue.user_id
           WHERE ${scope.sql}
             AND ${clinicTodayQueueSql("queue")}
             AND queue.status IN ('dentist', 'checked_in', 'waiting', 'preparing')
           ORDER BY ${require("../services/branchCheckIn").QUEUE_ORDER_SQL}
             LIMIT 1`,
          scope.params
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM dentist_portal_notifications
           WHERE user_id = $1 AND read_at IS NULL
           ${
             req.branchAccess?.activeBranch?.id
               ? visibleNotificationSql("dentist_portal_notifications", req.branchAccess.activeBranch.id, 2)
               : ""
           }`,
          req.branchAccess?.activeBranch?.id
            ? [String(req.dentist.id), req.branchAccess.activeBranch.id]
            : [String(req.dentist.id)]
        ).catch((error) => {
          if (error.code === "42P01" || error.code === "42703") {
            return { rows: [{ count: "0" }] };
          }
          throw error;
        }),
      ]);

      const specialization =
        req.dentist.specialization || "Dental Specialist";
      const fullName = `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim();

      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        date: floor.clinicDate,
        clinicDate: floor.clinicDate,
        timezone: floor.timezone,
        dentist: {
          id: req.dentist.id,
          fullName: fullName === "Dr." ? "Dentist" : fullName,
          specialization,
          catalogDentistId: req.dentist.catalog_dentist_id || null,
        },
        metrics: {
          todaysTarget: floor.bookedToday,
          bookedToday: floor.bookedToday,
          remainingQueue: floor.checkedIn + floor.waiting,
          checkedIn: floor.checkedIn,
          waiting: floor.waiting,
          inTreatment: floor.inTreatment,
          completedToday: floor.queueCompletedToday,
          noShowToday: floor.queueNoShowToday,
          unreadNotifications: count(unreadResult.rows[0]),
        },
        schedulePreview,
        nextPatient: nextResult.rows[0] ? mapQueueEntry(nextResult.rows[0]) : null,
      });
    } catch (error) {
      console.error("Dentist dashboard error:", error.message);
      return res.status(500).json({ message: "Unable to load the dentist dashboard." });
    }
  });

  router.get("/queue", async (req, res) => {
    if (!req.branchAccess?.activeBranch && !req.branchAccess?.legacy) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        updatedAt: new Date().toISOString(),
        queue: [],
      });
    }
    const scope = dentistScopeClause("appointment", req.dentist, req.branchAccess.activeBranch?.id);
    const tab = stringValue(req.query.tab, 40)?.toLowerCase() || "inline";
    const needsReviewTab = tab === "needs_review" || tab === "review";
    let statusFilter;
    if (tab === "inline" || tab === "in_line") {
      statusFilter = `queue.status IN ('checked_in', 'waiting')`;
    } else if (tab === "completed") {
      statusFilter = `queue.status = 'completed'`;
    } else if (tab === "no_show") {
      statusFilter = `queue.status IN ('no_show', 'skipped')`;
    } else if (tab === "waiting") {
      statusFilter = `queue.status = 'waiting'`;
    } else if (tab === "checked_in") {
      statusFilter = `queue.status = 'checked_in'`;
    } else if (needsReviewTab) {
      statusFilter = `queue.status = 'needs_review'`;
    } else {
      statusFilter = `queue.status IN ('preparing', 'dentist')`;
    }
    const dateFilter = needsReviewTab
      ? `queue.status = 'needs_review'`
      : clinicTodayQueueSql("queue");

    try {
      await repairOrphanWalkInQueueForDentist(db, req.dentist, req.branchAccess?.activeBranch?.id || null);
      const queryArgs = { scope, dateFilter, statusFilter, needsReviewTab };
      let result;
      try {
        result = await queryAssignedDentistQueue(db, { ...queryArgs, includeOptional: true });
      } catch (schemaError) {
        if (!isOptionalQueueSchemaError(schemaError)) throw schemaError;
        console.warn("Dentist queue optional columns skipped:", schemaError.code, schemaError.message);
        result = await queryAssignedDentistQueue(db, { ...queryArgs, includeOptional: false });
      }

      let counts = { ongoing: 0, inline: 0, completed: 0, needs_review: 0 };
      try {
        const countsResult = await db.query(
          `SELECT
             COUNT(*) FILTER (
               WHERE queue.status IN ('preparing', 'dentist')
                 AND ${clinicTodayQueueSql("queue")}
             ) AS ongoing,
             COUNT(*) FILTER (
               WHERE queue.status IN ('checked_in', 'waiting')
                 AND ${clinicTodayQueueSql("queue")}
             ) AS inline,
             COUNT(*) FILTER (
               WHERE queue.status IN ('completed', 'no_show')
                 AND ${clinicTodayQueueSql("queue")}
             ) AS completed,
             COUNT(*) FILTER (WHERE queue.status = 'needs_review') AS needs_review
           FROM patient_portal_queue_entries AS queue
           JOIN patient_portal_appointments AS appointment
             ON appointment.id = queue.appointment_id
           WHERE ${scope.sql}`,
          scope.params
        );
        counts = {
          ongoing: count(countsResult.rows[0], "ongoing"),
          inline: count(countsResult.rows[0], "inline"),
          completed: count(countsResult.rows[0], "completed"),
          needs_review: count(countsResult.rows[0], "needs_review"),
        };
      } catch (countError) {
        console.warn("Dentist queue counts skipped:", countError.code, countError.message);
      }

      const grouped = await clinicalPatients.listTreatmentsForQueueEntries(
        db,
        result.rows.map((row) => row.id)
      );
      const recordIdsByUser = await listClinicalRecordIdsByUserIds(
        db,
        result.rows.map((row) => row.user_id)
      );
      const queueRows = result.rows.map((row) => {
        const record = recordIdsByUser.get(String(row.user_id));
        return {
          ...row,
          procedures: grouped.get(Number(row.id)) || [],
          clinical_record_id: record?.id || null,
          record_code: record?.recordCode || null,
        };
      });

      return res.json({
        updatedAt: new Date().toISOString(),
        tab,
        counts,
        queue: queueRows.map(mapQueueEntry),
      });
    } catch (error) {
      const setup = dentistQueueSetupFailure(error);
      if (setup) {
        console.error("Dentist queue setup required:", error.code, error.message);
        return res.status(503).json(setup);
      }
      console.error("Dentist queue error:", error.code || "unknown", error.message);
      return res.status(500).json({ message: "Unable to load the treatment queue." });
    }
  });

  router.post("/queue/:id/review", async (req, res) => {
    const queueId = numericId(req.params.id);
    const outcome = stringValue(req.body?.outcome, 40)?.toLowerCase();
    if (!queueId) {
      return res.status(400).json({ message: "A valid visit is required." });
    }
    try {
      const scope = dentistScopeClause("appointment", req.dentist, req.branchAccess?.activeBranch?.id);
      const belongs = await db.query(
        `SELECT queue.id, queue.user_id, queue.status, queue.branch_id
         FROM patient_portal_queue_entries AS queue
         JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
         WHERE queue.id = $${scope.params.length + 1}
           AND ${scope.sql}`,
        [...scope.params, queueId]
      );
      const row = belongs.rows[0];
      if (!row) {
        return res.status(403).json({ message: "Only the assigned dentist can review this encounter." });
      }
      const saved = await finalizeNeedsReviewVisit(db, {
        queueId,
        patientUserId: row.user_id,
        branchId: req.branchAccess?.activeBranch?.id || null,
        outcome,
        reason: stringValue(req.body?.reason, 500),
        actor: {
          actorId: req.dentist.id,
          actorName: `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim(),
          actorRole: "dentist",
        },
      });
      return res.json({
        message:
          saved.status === "completed"
            ? "Visit marked Completed after dentist review."
            : "Visit marked Cancelled after dentist review.",
        visit: {
          queueEntryId: Number(saved.id),
          token: saved.token,
          status: displayQueueStatus(saved.status),
          checkedInAt: saved.checked_in_at,
          reviewedAt: saved.reviewed_at,
          reviewedBy: saved.reviewed_by || null,
        },
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, error.message);
      console.error("Dentist queue review error:", error.message);
      return res.status(500).json({ message: "Unable to finalize this visit." });
    }
  });

  async function assertQueueBelongsToDentist(client, queueId, dentist, branchId) {
    const scope = dentistScopeClause("appointment", dentist, branchId);
    const result = await client.query(
      `SELECT
         queue.id,
         queue.user_id,
         queue.appointment_id,
         queue.token,
         queue.position,
         queue.status,
         queue.estimated_wait_minutes
       FROM patient_portal_queue_entries AS queue
       JOIN patient_portal_appointments AS appointment
         ON appointment.id = queue.appointment_id
       WHERE queue.id = $${scope.params.length + 1}
         AND ${scope.sql}
       FOR UPDATE OF queue`,
      [...scope.params, queueId]
    );
    return result.rows[0] || null;
  }

  router.post("/queue/recalculate-estimates", async (req, res) => {
    try {
      const result = await safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      if (result.ok) {
        scheduleApproachingQueueSms(req.branchAccess?.activeBranch?.id);
      }
      return res.json({
        message: result.ok
          ? "Queue wait estimates recalculated."
          : "Queue wait estimates could not be fully recalculated.",
        updated: result.updated || 0,
        calculatedAt: result.calculatedAt || new Date().toISOString(),
      });
    } catch (error) {
      console.error("Dentist wait estimate recalculation error:", error.message);
      return res.status(500).json({ message: "Unable to recalculate queue estimates." });
    }
  });

  router.post("/queue/call-next", async (req, res) => {
    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const scope = dentistScopeClause("appointment", req.dentist, req.branchAccess?.activeBranch?.id);
      const nextResult = await client.query(
        `SELECT queue.id
         FROM patient_portal_queue_entries AS queue
         JOIN patient_portal_appointments AS appointment
           ON appointment.id = queue.appointment_id
         WHERE ${scope.sql}
           AND ${clinicTodayQueueSql("queue")}
           AND queue.status IN ('checked_in', 'waiting', 'preparing')
         ORDER BY ${require("../services/branchCheckIn").QUEUE_ORDER_SQL}
         LIMIT 1
         FOR UPDATE OF queue SKIP LOCKED`,
        scope.params
      );

      if (!nextResult.rows.length) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "No patients are waiting in your queue." });
      }

      const queueId = nextResult.rows[0].id;
      const current = await assertQueueBelongsToDentist(client, queueId, req.dentist, req.branchAccess?.activeBranch?.id);
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Queue entry not found for this dentist." });
      }

      // Complete any previous in-chair patient for this dentist before calling next.
      const previousServing = await client.query(
        `SELECT queue.id, queue.user_id, queue.appointment_id
         FROM patient_portal_queue_entries AS queue
         JOIN patient_portal_appointments AS appointment
           ON appointment.id = queue.appointment_id
         WHERE ${scope.sql}
           AND ${clinicTodayQueueSql("queue")}
           AND queue.status = 'dentist'
           AND queue.id <> $${scope.params.length + 1}`,
        [...scope.params, queueId]
      );

      await client.query(
        `UPDATE patient_portal_queue_entries AS queue
         SET status = 'completed', updated_at = CURRENT_TIMESTAMP
         FROM patient_portal_appointments AS appointment
         WHERE appointment.id = queue.appointment_id
           AND ${scope.sql}
           AND ${clinicTodayQueueSql("queue")}
           AND queue.status = 'dentist'
           AND queue.id <> $${scope.params.length + 1}`,
        [...scope.params, queueId]
      );

      for (const previous of previousServing.rows) {
        await recordTreatmentComplete(client, {
          patientUserId: previous.user_id,
          appointmentId: previous.appointment_id,
          queueEntryId: previous.id,
        });
      }

      const updatedResult = await client.query(
        `UPDATE patient_portal_queue_entries
         SET status = 'preparing',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
          RETURNING *`,
        [queueId]
      );
      await recordQueueStatusEvent(client, {
        queueEntryId: queueId,
        fromStatus: current.status,
        toStatus: "preparing",
        actorId: req.dentist.id,
        actorRole: "dentist",
      });
      await recomputeWaitsBehind(client, 1);

      if (current.appointment_id) {
        await client.query(
          `UPDATE patient_portal_appointments
           SET status = 'checked_in', updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [current.appointment_id]
        );
      }

      if (current.status !== "preparing") {
        await notifyPatient(client, {
          userId: current.user_id,
          type: "queue",
          title: "You are next",
          body: `Your queue status is now ${displayQueueStatus("preparing").replaceAll("_", " ")}. Please proceed to the treatment chair.`,
          entityType: "queue",
          entityId: current.id,
        });
      }

      const clinicalRecord = await clinicalPatients.findOrCreateClinicalRecordForUser(
        client,
        current.user_id,
        { id: req.dentist.id, role: "dentist" }
      );

      await client.query("COMMIT");
      transactionOpen = false;

      if (clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId: current.user_id,
            queueEntry: { ...updatedResult.rows[0], status: "preparing" },
            actorRole: "dentist",
            actorId: req.dentist?.id,
          })
          .catch((smsError) => console.warn("Dentist queue SMS failed:", smsError.message));
      }
      scheduleApproachingQueueSms(current.branch_id || req.branchAccess?.activeBranch?.id);

      const detail = await db.query(
        `SELECT
           queue.id,
           queue.token,
           queue.position,
           queue.status,
           queue.estimated_wait_minutes,
           queue.wait_estimate_min_minutes,
           queue.wait_estimate_max_minutes,
           queue.wait_estimate_duration_minutes,
           queue.wait_estimate_call_start,
           queue.wait_estimate_call_end,
           queue.wait_estimate_method,
           queue.wait_estimate_at,
           queue.serving_started_at,
           queue.checked_in_at,
           queue.appointment_id,
           queue.user_id,
           appointment.service_name,
           appointment.dentist_id,
           appointment.dentist_name,
           appointment.appointment_date,
           appointment.appointment_time,
           patient.id AS patient_id,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
           patient.phone AS patient_phone
         FROM patient_portal_queue_entries AS queue
         JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
         JOIN users AS patient ON patient.id::text = queue.user_id
         WHERE queue.id = $1`,
        [updatedResult.rows[0].id]
      );

      const grouped = await clinicalPatients.listTreatmentsForQueueEntries(db, [updatedResult.rows[0].id]);
      const calledRow = {
        ...detail.rows[0],
        procedures: grouped.get(Number(updatedResult.rows[0].id)) || [],
        clinical_record_id: clinicalRecord?.id || null,
        record_code: clinicalRecord?.recordCode || null,
      };

      return res.json({
        message: "Next patient called. Fill out the treatment form, then press Start Treatment.",
        queueEntry: mapQueueEntry(calledRow),
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Dentist call-next error:", error.message);
      return res.status(500).json({ message: "Unable to call the next patient." });
    } finally {
      client.release();
    }
  });

  router.post("/queue/:id/start-treatment", async (req, res) => {
    const queueId = numericId(req.params.id);
    const procedureBodies = procedureBodiesFromRequest(req);

    if (!queueId) {
      return res.status(400).json({ message: "A valid queue entry id is required." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const current = await assertQueueBelongsToDentist(client, queueId, req.dentist, req.branchAccess?.activeBranch?.id);
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Queue entry not found for this dentist." });
      }

      const queueStatus = String(current.status || "").toLowerCase();
      if (queueStatus === "completed" || queueStatus === "no_show") {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({ message: "This queue entry is no longer eligible to start treatment." });
      }

      const patientResult = await client.query(
        `SELECT id, first_name, last_name, email, phone,
                CONCAT_WS(' ', first_name, last_name) AS full_name
         FROM users
         WHERE id::text = $1
         LIMIT 1`,
        [String(current.user_id)]
      );
      const patient = patientResult.rows[0];
      if (!patient) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Patient account linked to this queue entry was not found." });
      }

      const dentistName =
        stringValue(req.body?.dentistName, 160) ||
        `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim() ||
        "Clinic Dentist";

      const clinicalRecord = await clinicalPatients.findOrCreateClinicalRecordForUser(
        client,
        current.user_id,
        { id: req.dentist.id, role: "dentist" }
      );

      if (procedureBodies.length) {
        await saveVisitProcedureRows(client, {
          queue: current,
          clinicalRecordId: clinicalRecord.id,
          dentist: req.dentist,
          dentistName,
          procedureBodies,
          plannedOnly: true,
          originatingBranchId: req.branchAccess?.activeBranch?.id || null,
        });
      }

      const visitTreatments = await clinicalPatients.listTreatmentsForVisit(client, {
        queueEntryId: queueId,
        appointmentId: current.appointment_id || null,
      });
      const remaining = visitTreatments.filter((item) => {
        const status = String(item.status || "").toLowerCase();
        return status !== "completed" && status !== "cancelled";
      });
      if (!remaining.length) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(400).json({
          message: "Add at least one procedure before starting ongoing treatment.",
        });
      }

      const alreadyServing = queueStatus === "dentist";
      let currentProcedure =
        remaining.find((item) => String(item.status || "").toLowerCase() === "in_progress") || null;
      if (!currentProcedure) {
        currentProcedure = await clinicalPatients.promoteNextVisitProcedure(client, {
          clinicalRecordId: clinicalRecord.id,
          queueEntryId: queueId,
          appointmentId: current.appointment_id || null,
          actorId: String(req.dentist.id),
        });
      }
      if (!currentProcedure) {
        const error = new Error("Unable to activate the first procedure for this visit.");
        error.status = 500;
        throw error;
      }

      const updatedResult = await client.query(
        `UPDATE patient_portal_queue_entries
         SET status = 'dentist',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING *`,
        [queueId]
      );

      if (!alreadyServing) {
        await markQueueServingStarted(client, queueId);
        await recordTreatmentStart(client, {
          patientUserId: current.user_id,
          appointmentId: current.appointment_id || null,
          queueEntryId: queueId,
          procedureType: currentProcedure.treatment,
          dentistId: req.dentist?.id,
          treatmentId: currentProcedure.id,
        });
      }

      if (current.appointment_id) {
        await client.query(
          `UPDATE patient_portal_appointments
           SET status = 'checked_in', updated_at = CURRENT_TIMESTAMP
           WHERE id = $1
             AND status NOT IN ('completed', 'cancelled', 'no_show')`,
          [current.appointment_id]
        );
      }

      await recomputeWaitsBehind(client, current.position);

      if (!alreadyServing) {
        await notifyPatient(client, {
          userId: current.user_id,
          type: "queue",
          title: "Treatment started",
          body: `Your ${currentProcedure.treatment} treatment has started with ${dentistName}.`,
          entityType: "queue",
          entityId: current.id,
        });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      const procedures = await clinicalPatients.listTreatmentsForVisit(db, {
        queueEntryId: queueId,
        appointmentId: current.appointment_id || null,
      });
      const serialized = procedures.map(serializeDentistTreatment);
      const currentSerialized =
        serialized.find((item) => String(item.status || "").toLowerCase() === "in_progress") ||
        serializeDentistTreatment(currentProcedure);

      return res.status(alreadyServing ? 200 : 201).json({
        message: alreadyServing
          ? "Visit procedures are already in treatment."
          : "Ongoing treatment started. All planned procedures are on this same visit.",
        queueEntry: {
          id: updatedResult.rows[0].id,
          token: updatedResult.rows[0].token,
          sequence: updatedResult.rows[0].position,
          status: displayQueueStatus(updatedResult.rows[0].status),
          waitMinutes: Number(updatedResult.rows[0].estimated_wait_minutes || 0),
        },
        patient: {
          id: clinicalRecord.id,
          userId: String(current.user_id),
          fullName: clinicalRecord.fullName || patient.full_name || "Patient",
          recordCode: clinicalRecord.recordCode || null,
        },
        treatment: currentSerialized,
        procedures: serialized,
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist start-treatment error:", error.message, error.code || "", error.detail || "");
      return res.status(500).json({
        message: error.message || "Unable to start treatment and save the patient record.",
        detail: error.message,
        code: error.code || undefined,
      });
    } finally {
      client.release();
    }
  });

  router.post("/queue/:id/procedures", async (req, res) => {
    const queueId = numericId(req.params.id);
    const procedureBodies = procedureBodiesFromRequest(req);

    if (!queueId) {
      return res.status(400).json({ message: "A valid queue entry id is required." });
    }
    if (!procedureBodies.length) {
      return res.status(400).json({ message: "Select a treatment type." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const current = await assertQueueBelongsToDentist(client, queueId, req.dentist, req.branchAccess?.activeBranch?.id);
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Queue entry not found for this dentist." });
      }

      const queueStatus = String(current.status || "").toLowerCase();
      if (!QUEUE_PROCEDURE_STATUSES.has(queueStatus)) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "Procedures can be added while the patient is waiting or already in treatment.",
        });
      }

      const dentistName =
        stringValue(req.body?.dentistName, 160) ||
        `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim() ||
        "Clinic Dentist";

      const clinicalRecord = await clinicalPatients.findOrCreateClinicalRecordForUser(
        client,
        current.user_id,
        { id: req.dentist.id, role: "dentist" }
      );

      const created = await saveVisitProcedureRows(client, {
        queue: current,
        clinicalRecordId: clinicalRecord.id,
        dentist: req.dentist,
        dentistName,
        procedureBodies,
        plannedOnly: queueStatus !== "dentist",
        originatingBranchId: req.branchAccess?.activeBranch?.id || null,
      });

      const startedNow = created.find((item) => String(item.status || "").toLowerCase() === "in_progress");
      if (startedNow && queueStatus === "dentist") {
        await recordTreatmentStart(client, {
          patientUserId: current.user_id,
          appointmentId: current.appointment_id || null,
          queueEntryId: queueId,
          procedureType: startedNow.treatment,
          dentistId: req.dentist?.id,
          treatmentId: startedNow.id,
        });
      }

      await recomputeWaitsBehind(client, 1);

      if (queueStatus === "dentist") {
        const names = created.map((item) => item.treatment).filter(Boolean).join(", ");
        await notifyPatient(client, {
          userId: current.user_id,
          type: "queue",
          title: "Additional procedure added",
          body: `Another procedure (${names || "additional treatment"}) was added to your current visit.`,
          entityType: "queue",
          entityId: current.id,
        });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      const procedures = await clinicalPatients.listTreatmentsForVisit(db, {
        queueEntryId: queueId,
        appointmentId: current.appointment_id || null,
      });
      const count = created.length;

      return res.status(201).json({
        message:
          queueStatus === "dentist"
            ? count === 1
              ? `${created[0].treatment} added to this visit. The current treatment continues.`
              : `${count} procedures added to this visit. The current treatment continues.`
            : count === 1
              ? `${created[0].treatment} saved as a planned procedure. Start ongoing treatment when ready.`
              : `${count} procedures saved as a planned visit. Start ongoing treatment when ready.`,
        treatment: serializeDentistTreatment(created[0]),
        treatments: created.map(serializeDentistTreatment),
        procedures: procedures.map(serializeDentistTreatment),
        queueEntry: {
          id: current.id,
          token: current.token,
          sequence: current.position,
          status: displayQueueStatus(current.status),
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist queue add-procedure error:", error.message);
      return res.status(500).json({ message: "Unable to add the procedure to this visit." });
    } finally {
      client.release();
    }
  });

  router.patch("/queue/:id", async (req, res) => {
    const queueId = numericId(req.params.id);
    const submittedStatus = stringValue(req.body?.status, 40)?.toLowerCase();
    const databaseStatus = QUEUE_STATUS_MAP[submittedStatus];
    const durationMinutes = Number.parseInt(req.body?.durationMinutes, 10);
    const hasDuration = Number.isSafeInteger(durationMinutes) && durationMinutes > 0;

    if (!queueId || !databaseStatus) {
      return res.status(400).json({ message: "Choose a valid queue status." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const current = await assertQueueBelongsToDentist(client, queueId, req.dentist, req.branchAccess?.activeBranch?.id);
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({
          message: "Queue entry not found for this dentist.",
        });
      }
      if (isClosedDayQueueStatus(current.status) || isClosedDayQueueStatus(databaseStatus)) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "Closed-day visits are finalized from Needs Review, not the live queue.",
        });
      }
      if (req.branchAccess?.paused) {
        const underway = ["dentist", "preparing"].includes(String(current.status || "").toLowerCase());
        const finishing = databaseStatus === "completed" || databaseStatus === "no_show";
        if (!underway || !finishing) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(409).json({
            message: "This branch is inactive. Only a consultation already underway can be finished.",
          });
        }
      }

      let completedTreatment = null;
      let nextProcedure = null;
      let visitComplete = databaseStatus !== "completed";
      let queueStatus = databaseStatus;

      if (databaseStatus === "completed") {
        const visitResult = await clinicalPatients.completeCurrentVisitProcedure(
          client,
          current.user_id,
          {
            appointmentId: current.appointment_id || null,
            queueEntryId: queueId,
            durationMinutes: hasDuration ? durationMinutes : null,
          },
          { id: req.dentist.id, role: "dentist" }
        );
        completedTreatment = visitResult.completed;
        nextProcedure = visitResult.next;
        visitComplete = visitResult.visitComplete;
        queueStatus = visitComplete ? "completed" : "dentist";
        await recordTreatmentComplete(client, {
          patientUserId: current.user_id,
          appointmentId: current.appointment_id || null,
          queueEntryId: queueId,
          durationMinutes: hasDuration ? durationMinutes : completedTreatment?.durationMinutes,
          treatmentId: completedTreatment?.id,
        });
        if (nextProcedure) {
          await recordTreatmentStart(client, {
            patientUserId: current.user_id,
            appointmentId: current.appointment_id || null,
            queueEntryId: queueId,
            procedureType: nextProcedure.treatment,
            dentistId: req.dentist?.id,
            treatmentId: nextProcedure.id,
          });
        }
      }

      const updatedResult = await client.query(
        `UPDATE patient_portal_queue_entries
         SET status = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
          RETURNING *`,
        [queueStatus, queueId]
      );
      await recordQueueStatusEvent(client, {
        queueEntryId: queueId,
        fromStatus: current.status,
        toStatus: queueStatus,
        actorId: req.dentist.id,
        actorRole: "dentist",
      });

      if (current.appointment_id) {
        const appointmentStatus =
          queueStatus === "completed"
            ? "completed"
            : queueStatus === "no_show"
              ? "no_show"
              : "checked_in";
        await client.query(
          `UPDATE patient_portal_appointments
           SET status = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [appointmentStatus, current.appointment_id]
        );
        if (
          clinicSms?.handleAppointmentEvent &&
          (appointmentStatus === "completed" || appointmentStatus === "no_show")
        ) {
          clinicSms
            .handleAppointmentEvent({
              appointment: {
                id: current.appointment_id,
                user_id: current.user_id,
                status: appointmentStatus,
              },
              action: "complete",
              actorRole: "dentist",
              actorId: req.dentist?.id,
              sendImmediate: false,
            })
            .catch((smsError) => console.warn("Appointment reminder cancel failed:", smsError.message));
        }
      }

      if (databaseStatus === "dentist") {
        await markQueueServingStarted(client, queueId);
      }
      await recomputeWaitsBehind(client, current.position);

      const savedQueueStatus = updatedResult.rows[0].status;
      const procedureAdvanced = databaseStatus === "completed" && Boolean(nextProcedure);
      if (savedQueueStatus !== current.status || procedureAdvanced) {
        const savedLabel = displayQueueStatus(savedQueueStatus).replaceAll("_", " ");
        await notifyPatient(client, {
          userId: current.user_id,
          type: "queue",
          title:
            databaseStatus === "completed" && visitComplete
              ? "Treatment completed"
              : procedureAdvanced
                ? "Next procedure started"
                : "Treatment status updated",
          body:
            databaseStatus === "completed" && visitComplete
              ? "Your visit has been marked as completed. Thank you for visiting Amethyst Dental."
              : procedureAdvanced
                ? `Your dentist is continuing with ${nextProcedure.treatment}. Your queue status is ${savedLabel}.`
                : `Your treatment status is now ${savedLabel}.`,
          entityType: "queue",
          entityId: current.id,
        });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      if (clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId: current.user_id,
            queueEntry: updatedResult.rows[0],
            actorRole: "dentist",
            actorId: req.dentist?.id,
          })
          .catch((smsError) => console.warn("Dentist queue SMS failed:", smsError.message));
      }
      scheduleApproachingQueueSms(current.branch_id || req.branchAccess?.activeBranch?.id);

      return res.json({
        message:
          databaseStatus === "completed"
            ? visitComplete
              ? completedTreatment
                ? "Visit completed and treatment saved to the patient record."
                : "Visit completed."
              : `Procedure saved. Next: ${nextProcedure?.treatment || "additional procedure in progress"}.`
            : "Queue status updated.",
        visitComplete: databaseStatus === "completed" ? visitComplete : undefined,
        nextProcedure: nextProcedure
          ? {
              id: nextProcedure.id,
              treatment: nextProcedure.treatment,
              status: nextProcedure.status,
            }
          : null,
        queueEntry: {
          id: updatedResult.rows[0].id,
          token: updatedResult.rows[0].token,
          sequence: updatedResult.rows[0].position,
          status: displayQueueStatus(updatedResult.rows[0].status),
          waitMinutes: Number(updatedResult.rows[0].estimated_wait_minutes || 0),
        },
        treatment: completedTreatment
          ? {
              id: completedTreatment.id,
              treatment: completedTreatment.treatment,
              status: completedTreatment.status,
              durationMinutes: completedTreatment.durationMinutes,
              clinicalRecordId: completedTreatment.clinicalRecordId,
            }
          : null,
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Dentist queue update error:", error.message);
      return res.status(500).json({ message: "Unable to update the queue entry." });
    } finally {
      client.release();
    }
  });

  async function recomputeWaitsBehind(client, afterPosition) {
    await client.query("SAVEPOINT optional_wait_estimate");
    try {
      await safeRecalculateQueueWaitEstimates(client, {
        fromPosition: Math.max(1, Number(afterPosition) || 1),
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      try {
        await client.query("RELEASE SAVEPOINT optional_wait_estimate");
      } catch (releaseError) {
        await client.query("ROLLBACK TO SAVEPOINT optional_wait_estimate");
        console.warn("Queue estimate was rolled back:", releaseError.message);
      }
    } catch (error) {
      try {
        await client.query("ROLLBACK TO SAVEPOINT optional_wait_estimate");
      } catch (rollbackError) {
        console.warn("Queue estimate could not be isolated:", rollbackError.message);
      }
      console.warn("Queue estimate skipped:", error.message);
    }
  }

  router.patch("/queue/:id/duration", async (req, res) => {
    const queueId = numericId(req.params.id);
    const durationMinutes = Number.parseInt(req.body?.durationMinutes, 10);

    if (!queueId || !Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
      return res.status(400).json({ message: "Provide a positive durationMinutes value." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const current = await assertQueueBelongsToDentist(client, queueId, req.dentist, req.branchAccess?.activeBranch?.id);
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Queue entry not found for this dentist." });
      }

      const appointmentResult = await client.query(
        `SELECT id, service_id, service_name, user_id
         FROM patient_portal_appointments
         WHERE id = $1
         LIMIT 1`,
        [current.appointment_id]
      );
      const appointment = appointmentResult.rows[0] || null;

      if (appointment?.service_id || appointment?.service_name) {
        await withSavepoint(client, "service_duration_catalog", async () => {
          await client.query(
            `INSERT INTO clinic_service_durations (service_id, service_name, default_duration_minutes, updated_at)
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT (service_id) DO UPDATE SET
               service_name = EXCLUDED.service_name,
               default_duration_minutes = EXCLUDED.default_duration_minutes,
               updated_at = CURRENT_TIMESTAMP`,
            [
              appointment.service_id || `custom-${appointment.id}`,
              appointment.service_name || "Dental visit",
              durationMinutes,
            ]
          );
        }).catch((error) => {
          if (error?.code !== "42P01") throw error;
        });
      }

      await withSavepoint(client, "queue_wait_estimate_duration", async () => {
        await client.query(
          `UPDATE patient_portal_queue_entries
           SET wait_estimate_duration_minutes = $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [durationMinutes, queueId]
        );
      }).catch((error) => {
        if (error?.code !== "42703") throw error;
      });

      await withSavepoint(client, "in_progress_treatment_duration", async () => {
        await client.query(
          `UPDATE clinic_patient_treatments
           SET duration_minutes = $1
           WHERE queue_entry_id = $2
             AND LOWER(COALESCE(status, '')) = 'in_progress'`,
          [durationMinutes, queueId]
        );
      }).catch((error) => {
        if (error?.code !== "42703" && error?.code !== "42P01") throw error;
      });

      await recomputeWaitsBehind(client, current.position);
      await client.query("COMMIT");
      transactionOpen = false;

      const refreshed = await db.query(
        `SELECT id, token, position, status, estimated_wait_minutes
         FROM patient_portal_queue_entries
         WHERE id = $1`,
        [queueId]
      );

      return res.json({
        message: "Procedure duration saved and queue waits recomputed.",
        queueEntry: {
          id: refreshed.rows[0].id,
          token: refreshed.rows[0].token,
          sequence: refreshed.rows[0].position,
          status: displayQueueStatus(refreshed.rows[0].status),
          waitMinutes: Number(refreshed.rows[0].estimated_wait_minutes || 0),
          durationMinutes,
        },
        serviceDurationMinutes: appointment
          ? await getServiceDurationMinutes(db, appointment.service_id, appointment.service_name)
          : durationMinutes,
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Dentist queue duration error:", error.message);
      return res.status(500).json({ message: "Unable to update procedure duration." });
    } finally {
      client.release();
    }
  });

  router.get("/appointments", async (req, res) => {
    if (!req.branchAccess?.activeBranch && !req.branchAccess?.legacy) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        today: [],
        upcoming: [],
        appointments: [],
      });
    }
    const scope = dentistScopeClause("appointment", req.dentist, req.branchAccess.activeBranch?.id);
    try {
      const [todayResult, upcomingResult] = await Promise.all([
        db.query(
          `SELECT
             appointment.*,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE ${scope.sql}
             AND ${dashboardOps.appointmentTodaySql("appointment")}
             AND appointment.status NOT IN ('cancelled')
           ORDER BY appointment.appointment_time ASC NULLS LAST`,
          scope.params
        ),
        db.query(
          `SELECT
             appointment.*,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE ${scope.sql}
             AND appointment.appointment_date > ${dashboardOps.clinicDateSql()}
             AND appointment.status IN ('pending', 'confirmed')
           ORDER BY appointment.appointment_date ASC, appointment.appointment_time ASC
           LIMIT 50`,
          scope.params
        ),
      ]);

      return res.json({
        todayAppointments: (await appointmentBookingServices.decorateRows(db, todayResult.rows)).map(
          mapAppointment
        ),
        upcomingAppointments: (await appointmentBookingServices.decorateRows(db, upcomingResult.rows)).map(
          mapAppointment
        ),
      });
    } catch (error) {
      console.error("Dentist appointments error:", error.message);
      return res.status(500).json({ message: "Unable to load appointments." });
    }
  });

  router.get("/patients", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId && !req.branchAccess?.legacy) {
      return res.json({ patients: [], total: 0 });
    }
    try {
      const listOptions = {
        search,
        limit: null,
        directory: true,
      };
      const [patients, total] = await Promise.all([
        clinicalPatients.listClinicalRecords(db, listOptions),
        clinicalPatients.countClinicalRecords(db, listOptions),
      ]);
      const visible = patients.map((record) => ({
        ...recordAccess.identityOf(record),
        recordCode: record.recordCode || null,
        isClinicalRecord: true,
      }));
      return res.json({ patients: visible, total: total == null ? visible.length : total });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist patients error:", error.message);
      return res.status(500).json({ message: "Unable to load patient records." });
    }
  });

  router.post("/patients", async (req, res) => {
    try {
      const record = await clinicalPatients.createClinicalRecord(db, req.body || {}, {
        id: req.dentist.id,
        role: "dentist",
      });

      await clinicalPatients.addClinicalTreatment(
        db,
        record.id,
        {
          treatment: req.body?.treatment || "Clinical intake / new patient",
          dentistName:
            `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim() ||
            "Amethyst Dentist",
          originatingBranchId: req.branchAccess?.activeBranch?.id || null,
          notes: req.body?.notes || "Registered from dentist patient records vault",
          treatmentDate: new Date().toISOString().slice(0, 10),
          status: "planned",
        },
        { id: req.dentist.id, role: "dentist" }
      );

      return res.status(201).json({
        message: "Patient clinical record created (not a login account).",
        patient: {
          ...record,
          patientName: record.fullName,
          isClinicalRecord: true,
        },
      });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist patient create error:", error.message);
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to create the patient record.",
      });
    }
  });

  router.patch("/patients/:id", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    // Dentist may edit clinical notes/address on any record.
    // Account-linked demographics (name/sex/age/birthdate/phone) are profile-owned and rejected by the service.
    const allowed = {};
    for (const key of [
      "firstName",
      "lastName",
      "email",
      "phone",
      "dateOfBirth",
      "age",
      "gender",
      "address",
      "notes",
    ]) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
        allowed[key] = req.body[key];
      }
    }

    try {
      await openPatientChart(req, recordId);
      const record = await clinicalPatients.updateClinicalRecord(db, recordId, allowed, {
        id: req.dentist.id,
        role: "dentist",
      });
      const [enriched] = await clinicalPatients.enrichRecordsFromLinkedProfiles(db, [record]);
      return res.json({
        message: "Patient record updated.",
        patient: {
          ...enriched,
          patientName: enriched.fullName,
          ageSex: enriched.ageSex || clinicalPatients.formatAgeSex(enriched.age, enriched.gender),
          isClinicalRecord: true,
          profileLocked: Boolean(enriched.profileLocked || enriched.linkedUserId),
        },
      });
    } catch (error) {
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to update the patient record.",
      });
    }
  });

  router.delete("/patients/:id", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      await openPatientChart(req, recordId);
      const record = await clinicalPatients.archiveClinicalRecord(db, recordId, {
        id: req.dentist.id,
        role: "dentist",
      });
      return res.json({
        message: "Patient record archived.",
        patient: { ...record, isClinicalRecord: true },
      });
    } catch (error) {
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to archive the patient record.",
      });
    }
  });

  router.get("/patients/:id", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      const access = opened.access;

      let appointments = [];
      try {
        const scoped = await db.query(
          `SELECT id, service_name, appointment_date, appointment_time, status, branch_id, dentist_id
           FROM patient_portal_appointments
           WHERE user_id = $1
             AND branch_id::text = ANY($2::text[])
             AND status = ANY($3::text[])`,
          [
            String(detail.record.linkedUserId || ""),
            access.encounterBranchIds,
            recordAccess.OPEN_APPOINTMENT_STATUSES,
          ]
        );
        const dentistIds = new Set(
          [req.dentist.id, req.dentist.catalog_dentist_id].filter(Boolean).map(String)
        );
        appointments = scoped.rows
          .filter((row) => dentistIds.has(String(row.dentist_id)))
          .map((row) => ({
            id: row.id,
            treatment: row.service_name,
            date: row.appointment_date,
            time: row.appointment_time,
            status: row.status,
            branchId: row.branch_id,
          }));
      } catch (appointmentError) {
        if (appointmentError.code !== "42703" && appointmentError.code !== "42P01") {
          console.warn("Dentist clinical appointments lookup failed:", appointmentError.message);
        }
      }

      const patientNextAppointment = clinicalPatients.resolveClinicalNextAppointment(
        detail.record,
        appointments
      );

      const branchNames = new Map();
      try {
        const named = await db.query(`SELECT id, name FROM clinic_branches`);
        for (const row of named.rows) branchNames.set(String(row.id), row.name);
      } catch (error) {
        if (error.code !== "42P01") throw error;
      }

      await recordAccess.audit(db, req, {
        action: "cross_branch_chart_read",
        targetType: "clinical_record",
        targetId: String(detail.record.id),
        targetLabel: recordAccess.identityOf(detail.record).patientId,
        detail: `Ordinary chart read. Encounter branches ${access.encounterBranchIds.join(",")}.`,
      });

      const presentedHistory = recordAccess.presentVisibleTreatments(detail.treatments, access);
      const localClinical = Boolean(access.localRelationship || presentedHistory.treatments.length);
      const identity = {
        ...recordAccess.identityOf(detail.record),
        patientName: detail.record.fullName,
        recordCode: detail.record.recordCode || null,
        isClinicalRecord: true,
      };
      const treatments = presentedHistory.treatments.map((presented) => {
        const row = detail.treatments.find((item) => String(item.id) === String(presented.id)) || {};
        const amountCharged = Number(row.amountCharged || 0);
        const amountPaid = Number(row.amountPaid || 0);
        return {
          ...presented,
          originatingBranchName:
            row.originatingBranchName ||
            branchNames.get(String(row.originatingBranchId || presented.originatingBranchId || "")) ||
            null,
          durationMinutes: row.durationMinutes,
          amountCharged,
          amountPaid,
          balance: Math.round((amountCharged - amountPaid) * 100) / 100,
          appointmentId: row.appointmentId,
          queueEntryId: row.queueEntryId || null,
          visitSequence: row.visitSequence || null,
        };
      });
      const patient = localClinical
        ? {
            ...detail.record,
            ...identity,
            ageSex:
              detail.record.ageSex ||
              clinicalPatients.formatAgeSex(detail.record.age, detail.record.gender),
            accountStatus: detail.record.linkedUserId ? "linked_account" : "clinical_record",
            patientCategory: detail.record.patientCategory || null,
            profileLocked: Boolean(detail.record.profileLocked || detail.record.linkedUserId),
            accountLinked: Boolean(detail.record.accountLinked || detail.record.linkedUserId),
            linkedUserId: detail.record.linkedUserId || null,
            lastTreatment: treatments[0]?.treatment || treatments[0]?.name || null,
            lastTreatmentDate: treatments[0]?.treatmentDate || treatments[0]?.date || null,
            amountPaid: treatments.reduce((sum, row) => sum + Number(row.amountPaid || 0), 0),
            nextAppointmentDate: patientNextAppointment?.date || null,
            nextAppointmentTime: patientNextAppointment?.time || null,
          }
        : identity;

      return res.json({
        patient,
        appointments: localClinical ? appointments : [],
        nextAppointment: localClinical ? patientNextAppointment : null,
        treatments,
        hasRestrictedCrossBranchHistory: presentedHistory.hasRestrictedCrossBranchHistory,
        restrictedHistory: presentedHistory.hasRestrictedCrossBranchHistory,
        restrictedHistoryMessage: presentedHistory.restrictedHistoryMessage,
        access: {
          grantExpiresAt:
            (access.grants || [])
              .map((grant) => grant.expiresAt)
              .filter(Boolean)
              .sort()[0] || null,
          hasRestrictedCrossBranchHistory: presentedHistory.hasRestrictedCrossBranchHistory,
          restrictedHistory: presentedHistory.hasRestrictedCrossBranchHistory,
          restrictedHistoryMessage: presentedHistory.restrictedHistoryMessage,
        },
        currentVisit: await clinicalPatients.listCurrentVisitForRecord(db, detail.record, {
          branchId: req.branchAccess?.activeBranch?.id || null,
        }),
        needsReviewVisits: await clinicalPatients.listNeedsReviewVisitsForRecord(db, detail.record, {
          branchId: req.branchAccess?.activeBranch?.id || null,
        }),
        wellness: await visibleWellness(db, detail, access),
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to load the patient record.");
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist patient detail error:", error.message);
      return res.status(500).json({ message: "Unable to load the patient record." });
    }
  });

  router.post("/patients/:id/queue-visits/:queueId/review", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const queueId = numericId(req.params.queueId);
    const outcome = stringValue(req.body?.outcome, 40)?.toLowerCase();
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !queueId) {
      return res.status(400).json({ message: "A valid patient record and visit are required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const linkedUserId = opened.detail?.record?.linkedUserId;
      if (!linkedUserId) {
        return res.status(409).json({ message: "This clinical record is not linked to a patient visit." });
      }
      const saved = await finalizeNeedsReviewVisit(db, {
        queueId,
        patientUserId: linkedUserId,
        branchId: req.branchAccess?.activeBranch?.id || null,
        outcome,
        reason: stringValue(req.body?.reason, 500),
        actor: {
          actorId: req.dentist.id,
          actorName: `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim(),
          actorRole: "dentist",
        },
      });
      return res.json({
        message:
          saved.status === "completed"
            ? "Visit marked Completed after dentist review."
            : "Visit marked Cancelled after dentist review.",
        visit: {
          queueEntryId: Number(saved.id),
          token: saved.token,
          status: displayQueueStatus(saved.status),
          checkedInAt: saved.checked_in_at,
          reviewedAt: saved.reviewed_at,
        },
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, error.message);
      console.error("Dentist queue visit review error:", error.message);
      return res.status(500).json({ message: "Unable to finalize this visit." });
    }
  });

  router.put("/patients/:id/wellness-assessment", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      const branchId =
        opened.access.encounterBranchIds.find((id) => String(id) === String(req.branchAccess?.activeBranch?.id)) ||
        opened.access.encounterBranchIds[0];

      const wellness = await dentalWellness.saveAssessment(
        db,
        detail.record,
        req.body || {},
        req.dentist
      );
      try {
        await db.query(
          `UPDATE dental_wellness_assessments SET originating_branch_id = $2 WHERE clinical_record_id = $1`,
          [detail.record.id, branchId]
        );
      } catch (error) {
        if (error.code !== "42703" && error.code !== "42P01") throw error;
      }
      return res.json({
        message: "Dental wellness assessment saved.",
        wellness,
      });
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist wellness assessment error:", error.message);
      return res.status(500).json({ message: "Unable to save the wellness assessment." });
    }
  });

  router.get("/patients/:id/xrays", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;

      const linkedUserId = detail.record.linkedUserId;
      if (!linkedUserId) {
        return res.json({
          xrays: [],
          message: "No linked patient portal account — X-ray uploads appear after the patient registers.",
        });
      }

      const [documentsResult, analysesResult] = await Promise.all([
        db.query(
          `SELECT id, original_name, mime_type, byte_size, created_at, originating_branch_id
           FROM patient_portal_documents
           WHERE user_id = $1
             AND document_type = 'xray'
           ORDER BY created_at DESC`,
          [String(linkedUserId)]
        ).catch((error) => {
          if (error.code !== "42703") throw error;
          return db.query(
            `SELECT id, original_name, mime_type, byte_size, created_at
             FROM patient_portal_documents
             WHERE user_id = $1
               AND document_type = 'xray'
             ORDER BY created_at DESC`,
            [String(linkedUserId)]
          );
        }),
        db.query(
          `SELECT id, document_id, status, summary, findings_json, confidence, disclaimer, created_at, updated_at
           FROM patient_xray_analyses
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [String(linkedUserId)]
        ).catch((error) => {
          if (error?.code === "42P01") {
            return { rows: [] };
          }
          throw error;
        }),
      ]);

      const analysesByDocument = new Map(
        analysesResult.rows.map((row) => [String(row.document_id), row])
      );
      const documents = visibleDocuments(documentsResult.rows, opened.access, "xrays");

      return res.json({
        xrays: documents.map((document) => {
          const analysis = analysesByDocument.get(String(document.id));
          return {
            id: document.id,
            name: document.original_name,
            mimeType: document.mime_type,
            size: document.byte_size,
            uploadedAt: document.created_at,
            analysis: analysis
              ? {
                  id: analysis.id,
                  status: analysis.status,
                  summary: analysis.summary,
                  findings: analysis.findings_json,
                  confidence:
                    analysis.confidence != null ? Number(analysis.confidence) : null,
                  disclaimer: analysis.disclaimer,
                  createdAt: analysis.created_at,
                  updatedAt: analysis.updated_at,
                }
              : {
                  status: "unavailable",
                  disclaimer:
                    "Preliminary / supplementary information only. Not a clinical diagnosis.",
                },
          };
        }),
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to load patient X-rays.");
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist patient x-rays error:", error.message);
      return res.status(500).json({ message: "Unable to load patient X-rays." });
    }
  });

  router.get("/patients/:id/medical-documents", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      const linkedUserId = detail.record.linkedUserId;
      if (!linkedUserId) {
        return res.json({
          documents: [],
          message: "No linked patient portal account — dental documents appear after the patient registers.",
        });
      }

      let result;
      try {
        result = await db.query(
          `SELECT
             document.id,
             document.original_name,
             document.mime_type,
             document.byte_size,
             document.created_at,
             document.originating_branch_id,
             document.category,
             document.status,
             document.reviewed_at,
             document.reviewed_by_name,
             document.appointment_id,
             appointment.service_name,
             appointment.appointment_date,
             appointment.appointment_time
           FROM patient_portal_documents AS document
           LEFT JOIN patient_portal_appointments AS appointment
             ON appointment.id = document.appointment_id
           WHERE document.user_id = $1
             AND document.document_type = $2
           ORDER BY document.created_at DESC`,
          [String(linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      } catch (schemaError) {
        if (schemaError.code !== "42703") throw schemaError;
        result = await db.query(
          `SELECT id, original_name, mime_type, byte_size, created_at
           FROM patient_portal_documents
           WHERE user_id = $1
             AND document_type = $2
           ORDER BY created_at DESC`,
          [String(linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      }

      return res.json({
        documents: visibleDocuments(result.rows, opened.access, "medical_documents").map((row) =>
          medicalDocuments.mapMedicalDocument(row)
        ),
        disclaimer:
          "Uploaded files are supporting documentation only. Reviewing a file does not automatically grant medical clearance.",
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to load dental documents.");
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist medical documents error:", error.message);
      return res.status(500).json({ message: "Unable to load dental documents." });
    }
  });

  router.get("/patients/:id/medical-documents/:documentId/download", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      if (!detail.record.linkedUserId) {
        return res.status(404).json({ message: "Document not found." });
      }

      let result;
      try {
        result = await db.query(
          `SELECT original_name, stored_name, mime_type, originating_branch_id
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, String(detail.record.linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        result = await db.query(
          `SELECT original_name, stored_name, mime_type
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, String(detail.record.linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      }
      if (!result.rows.length) {
        return res.status(404).json({ message: "Document not found." });
      }
      if (!visibleDocuments(result.rows, opened.access, "medical_documents").length) {
        return res.status(403).json({ message: "Approval is required before this document can be opened." });
      }

      const document = result.rows[0];
      const resolved = await resolveStoredDocument(db, {
        uploadDirectory,
        storedName: document.stored_name,
      });
      if (!resolved) {
        return res.status(404).json({ message: "File missing, please re-upload.", code: "FILE_MISSING" });
      }
      const filePath = resolved.filePath;

      const safeName = String(document.original_name || "dental-document").replace(/[\r\n"]/g, "");
      const mime = medicalDocuments.ALLOWED_MIME.has(String(document.mime_type || "").toLowerCase())
        ? document.mime_type
        : "application/octet-stream";
      const inline =
        String(req.query.inline || "").toLowerCase() === "1" ||
        String(req.query.disposition || "").toLowerCase() === "inline";
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", mime);
      res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${safeName}"`);
      if (filePath) return res.sendFile(filePath);
      if (resolved?.buffer) return res.send(resolved.buffer);
      return res.status(404).json({ message: "File missing, please re-upload.", code: "FILE_MISSING" });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to download the medical document.");
      console.error("Dentist medical document download error:", error.message);
      return res.status(500).json({ message: "Unable to download the medical document." });
    }
  });

  router.patch("/patients/:id/medical-documents/:documentId", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    if (String(req.body?.status || "").toLowerCase() !== "reviewed") {
      return res.status(400).json({ message: "Only a reviewed status can be recorded for this document." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      if (!detail.record.linkedUserId) {
        return res.status(404).json({ message: "Document not found." });
      }

      const reviewerName = `${req.dentist?.first_name || ""} ${req.dentist?.last_name || ""}`.trim() || "Dentist";
      let result;
      try {
        result = await db.query(
          `UPDATE patient_portal_documents
           SET status = 'reviewed',
               reviewed_at = CURRENT_TIMESTAMP,
               reviewed_by = $1,
               reviewed_by_name = $2
           WHERE id = $3
             AND user_id = $4
             AND document_type = $5
           RETURNING *`,
          [
            String(req.dentist.id),
            reviewerName,
            req.params.documentId,
            String(detail.record.linkedUserId),
            medicalDocuments.DOCUMENT_TYPE,
          ]
        );
      } catch (schemaError) {
        if (schemaError.code === "42703") {
          return res.status(503).json({
            message: "Medical document review is not available. Run npm run migrate:patient-medical-documents.",
          });
        }
        throw schemaError;
      }

      if (!result.rows.length) {
        return res.status(404).json({ message: "Document not found." });
      }

      return res.json({
        document: medicalDocuments.mapMedicalDocument(result.rows[0]),
        message:
          "Marked as reviewed. This records that the file was seen; it does not automatically grant medical clearance.",
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to update the medical document.");
      console.error("Dentist medical document review error:", error.message);
      return res.status(500).json({ message: "Unable to update the medical document." });
    }
  });

  router.get("/patients/:id/dental-chart", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await openPatientChart(req, recordId);
      const presentedHistory = recordAccess.presentVisibleTreatments(opened.detail.treatments, opened.access);
      const allowedOrigins = [
        ...new Set([
          ...(opened.access.encounterBranchIds || []).map(String),
          ...(opened.access.grants || []).map((grant) => String(grant.branchId)),
        ]),
      ].filter(Boolean);
      const record = await db.query(
        `SELECT id FROM clinic_patient_records
         WHERE id = $1 AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1`,
        [recordId]
      );
      if (!record.rows.length) {
        return res.status(404).json({ message: "Patient record not found." });
      }

      // Ensure chart statuses reflect treatment history (DB-driven).
      try {
        await dentalChartSync.rebuildChartFromTreatments(
          db,
          recordId,
          {
            id: req.dentist.id,
            role: "dentist",
          },
          { originatingBranchIds: allowedOrigins }
        );
      } catch (rebuildError) {
        console.warn("Dental chart rebuild from treatments skipped:", rebuildError.message);
      }

      const result = await db.query(
        `SELECT
           id, tooth_number, condition_label, notes, created_by, created_by_role,
           created_at, updated_at,
           COALESCE(tooth_status, 'healthy') AS tooth_status,
           COALESCE(conditions_json, '[]'::jsonb) AS conditions_json,
           COALESCE(treatments_json, '[]'::jsonb) AS treatments_json,
           updated_by
         FROM clinic_dental_chart_entries
         WHERE clinical_record_id = $1
         ORDER BY tooth_number ASC`,
        [recordId]
      ).catch(async (error) => {
        if (error?.code === "42703") {
          // Enrichment columns not migrated yet — fall back to base chart columns.
          return db.query(
            `SELECT id, tooth_number, condition_label, notes, created_by, created_by_role, created_at, updated_at
             FROM clinic_dental_chart_entries
             WHERE clinical_record_id = $1
             ORDER BY tooth_number ASC`,
            [recordId]
          );
        }
        throw error;
      });

      return res.json({
        patientId: recordId,
        hasRestrictedCrossBranchHistory: presentedHistory.hasRestrictedCrossBranchHistory,
        restrictedHistory: presentedHistory.hasRestrictedCrossBranchHistory,
        restrictedHistoryMessage: presentedHistory.restrictedHistoryMessage,
        entries: result.rows.map((row) => {
          const conditions = Array.isArray(row.conditions_json)
            ? row.conditions_json
            : row.condition_label
              ? [row.condition_label]
              : [];
          const treatments = Array.isArray(row.treatments_json) ? row.treatments_json : [];
          return {
            id: row.id,
            toothNumber: row.tooth_number,
            conditionLabel: row.condition_label,
            conditions,
            condition: conditions,
            treatments,
            status: row.tooth_status || "healthy",
            notes: row.notes || "",
            createdBy: row.created_by,
            createdByRole: row.created_by_role,
            updatedBy: row.updated_by || row.created_by || null,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        }),
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to load the dental chart.");
      if (clinicalPatients.isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "Dental chart is not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Dentist dental chart load error:", error.message);
      return res.status(500).json({ message: "Unable to load the dental chart." });
    }
  });

  router.put("/patients/:id/dental-chart", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    const entries = Array.isArray(req.body?.entries) ? req.body.entries : null;
    const singleTooth = stringValue(req.body?.toothNumber, 20);
    const singleCondition = stringValue(req.body?.conditionLabel || req.body?.condition, 120);
    const bodyConditions = Array.isArray(req.body?.conditions)
      ? req.body.conditions
      : Array.isArray(req.body?.condition)
        ? req.body.condition
        : null;
    const bodyTreatments = Array.isArray(req.body?.treatments)
      ? req.body.treatments
      : Array.isArray(req.body?.treatment)
        ? req.body.treatment
        : [];
    const bodyStatus = stringValue(req.body?.status || req.body?.toothStatus, 40) || "healthy";

    if (!entries && !singleTooth) {
      return res.status(400).json({
        message: "Provide entries[] or toothNumber with chart fields.",
      });
    }

    function normalizeEntry(entry) {
      const toothNumber = stringValue(entry?.toothNumber || entry?.tooth, 20);
      const conditions = Array.isArray(entry?.conditions)
        ? entry.conditions.map((item) => stringValue(String(item), 80)).filter(Boolean)
        : Array.isArray(entry?.condition)
          ? entry.condition.map((item) => stringValue(String(item), 80)).filter(Boolean)
          : stringValue(entry?.conditionLabel || entry?.condition, 120)
            ? [stringValue(entry?.conditionLabel || entry?.condition, 120)]
            : ["healthy"];
      const treatments = Array.isArray(entry?.treatments)
        ? entry.treatments.map((item) => stringValue(String(item), 80)).filter(Boolean)
        : Array.isArray(entry?.treatment)
          ? entry.treatment.map((item) => stringValue(String(item), 80)).filter(Boolean)
          : [];
      const status = stringValue(entry?.status || entry?.toothStatus, 40) || "healthy";
      const conditionLabel = conditions[0] || "healthy";
      return {
        toothNumber,
        conditionLabel,
        conditions,
        treatments,
        status,
        notes: stringValue(entry?.notes, 2000),
      };
    }

    const normalizedEntries = entries
      ? entries.map(normalizeEntry).filter((entry) => entry.toothNumber)
      : [
          normalizeEntry({
            toothNumber: singleTooth,
            conditionLabel: singleCondition || (bodyConditions && bodyConditions[0]) || bodyStatus,
            conditions: bodyConditions,
            treatments: bodyTreatments,
            status: bodyStatus,
            notes: req.body?.notes,
          }),
        ].filter((entry) => entry.toothNumber);

    if (!normalizedEntries.length) {
      return res.status(400).json({ message: "At least one valid chart entry is required." });
    }

    await openPatientChart(req, recordId);
    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const record = await client.query(
        `SELECT id FROM clinic_patient_records
         WHERE id = $1 AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1
         FOR UPDATE`,
        [recordId]
      );
      if (!record.rows.length) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Patient record not found." });
      }

      const dentistId = String(req.dentist.id);
      const saved = [];
      for (const entry of normalizedEntries) {
        let result;
        try {
          result = await client.query(
            `INSERT INTO clinic_dental_chart_entries (
               clinical_record_id, tooth_number, condition_label, notes,
               created_by, created_by_role, tooth_status, conditions_json, treatments_json, updated_by
             ) VALUES ($1, $2, $3, $4, $5, 'dentist', $6, $7::jsonb, $8::jsonb, $5)
             ON CONFLICT (clinical_record_id, tooth_number) DO UPDATE SET
               condition_label = EXCLUDED.condition_label,
               notes = EXCLUDED.notes,
               tooth_status = EXCLUDED.tooth_status,
               conditions_json = EXCLUDED.conditions_json,
               treatments_json = EXCLUDED.treatments_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = CURRENT_TIMESTAMP
             RETURNING
               id, tooth_number, condition_label, notes, created_by, created_by_role,
               created_at, updated_at, tooth_status, conditions_json, treatments_json, updated_by`,
            [
              recordId,
              entry.toothNumber,
              entry.conditionLabel,
              entry.notes,
              dentistId,
              entry.status,
              JSON.stringify(entry.conditions),
              JSON.stringify(entry.treatments),
            ]
          );
        } catch (columnError) {
          if (columnError?.code !== "42703") throw columnError;
          result = await client.query(
            `INSERT INTO clinic_dental_chart_entries (
               clinical_record_id, tooth_number, condition_label, notes, created_by, created_by_role
             ) VALUES ($1, $2, $3, $4, $5, 'dentist')
             ON CONFLICT (clinical_record_id, tooth_number) DO UPDATE SET
               condition_label = EXCLUDED.condition_label,
               notes = EXCLUDED.notes,
               updated_at = CURRENT_TIMESTAMP
             RETURNING id, tooth_number, condition_label, notes, created_by, created_by_role, created_at, updated_at`,
            [recordId, entry.toothNumber, entry.conditionLabel, entry.notes, dentistId]
          );
        }
        saved.push({ ...result.rows[0], _entry: entry });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      return res.json({
        message: "Dental chart updated successfully.",
        patientId: recordId,
        entries: saved.map((row) => {
          const conditions = Array.isArray(row.conditions_json)
            ? row.conditions_json
            : row._entry?.conditions || (row.condition_label ? [row.condition_label] : []);
          const treatments = Array.isArray(row.treatments_json)
            ? row.treatments_json
            : row._entry?.treatments || [];
          return {
            id: row.id,
            toothNumber: row.tooth_number,
            conditionLabel: row.condition_label,
            conditions,
            condition: conditions,
            treatments,
            status: row.tooth_status || row._entry?.status || "healthy",
            notes: row.notes || "",
            createdBy: row.created_by,
            createdByRole: row.created_by_role,
            updatedBy: row.updated_by || row.created_by || null,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        }),
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.status) return sendAccessError(res, error, "Unable to save the dental chart.");
      if (clinicalPatients.isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "Dental chart is not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Dentist dental chart save error:", error.message);
      return res.status(500).json({ message: "Unable to save the dental chart." });
    } finally {
      client.release();
    }
  });

  router.delete("/patients/:id/dental-chart/:toothNumber", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const toothNumber = stringValue(req.params.toothNumber, 20);
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !toothNumber) {
      return res.status(400).json({ message: "A valid patient record ID and tooth number are required." });
    }

    try {
      await openPatientChart(req, recordId);
      const result = await db.query(
        `DELETE FROM clinic_dental_chart_entries
         WHERE clinical_record_id = $1
           AND tooth_number = $2
         RETURNING id, tooth_number`,
        [recordId, toothNumber]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Chart entry not found for that tooth." });
      }
      return res.json({
        message: `Tooth ${toothNumber} chart entry removed.`,
        toothNumber: result.rows[0].tooth_number,
      });
    } catch (error) {
      if (error.status) return sendAccessError(res, error, "Unable to remove the dental chart entry.");
      if (clinicalPatients.isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "Dental chart is not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Dentist dental chart delete error:", error.message);
      return res.status(500).json({ message: "Unable to remove the dental chart entry." });
    }
  });

  router.post("/patients/:id/treatments", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const dentistName =
        stringValue(req.body?.dentistName, 160) ||
        `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim();

      const procedureBodies = Array.isArray(req.body?.procedures)
        ? req.body.procedures
        : [req.body];
      if (!procedureBodies.length) {
        return res.status(400).json({ message: "At least one procedure is required." });
      }

      let appointmentId =
        Number.isSafeInteger(Number(req.body?.appointmentId)) && Number(req.body.appointmentId) > 0
          ? Number(req.body.appointmentId)
          : Number.isSafeInteger(Number(procedureBodies[0]?.appointmentId)) &&
              Number(procedureBodies[0].appointmentId) > 0
            ? Number(procedureBodies[0].appointmentId)
            : null;
      let queueEntryId =
        Number.isSafeInteger(Number(req.body?.queueEntryId)) && Number(req.body.queueEntryId) > 0
          ? Number(req.body.queueEntryId)
          : Number.isSafeInteger(Number(procedureBodies[0]?.queueEntryId)) &&
              Number(procedureBodies[0].queueEntryId) > 0
            ? Number(procedureBodies[0].queueEntryId)
            : null;

      const opened = await openPatientChart(req, recordId);
      const detail = opened.detail;
      const careBranchId =
        opened.access.encounterBranchIds.find((id) => String(id) === String(req.branchAccess?.activeBranch?.id)) ||
        opened.access.encounterBranchIds[0];
      const requestedCurrentVisit = Boolean(
        req.body?.forCurrentVisit ?? procedureBodies.some((item) => item?.forCurrentVisit)
      );
      if (!queueEntryId && detail?.record?.linkedUserId && (requestedCurrentVisit || procedureBodies.length > 1)) {
        const activeQueue = await clinicalPatients.findActiveQueueForUser(db, detail.record.linkedUserId, {
          branchId: req.branchAccess?.activeBranch?.id || null,
        });
        if (activeQueue) {
          queueEntryId = Number(activeQueue.id);
          appointmentId = appointmentId || Number(activeQueue.appointment_id) || null;
        }
      }
      let reviewVisitDate = null;
      if (queueEntryId) {
        const visit = await clinicalPatients.loadQueueEntryForRecord(db, {
          queueEntryId,
          linkedUserId: detail.record.linkedUserId,
          branchId: req.branchAccess?.activeBranch?.id || null,
        });
        if (!visit) {
          return res.status(409).json({ message: "That visit does not belong to this patient at this branch." });
        }
        if (!isReviewableQueueStatus(visit.status)) {
          return res.status(409).json({
            message: "Treatments can only be attached to the live visit or a Needs Review visit.",
          });
        }
        appointmentId = appointmentId || Number(visit.appointment_id) || null;
        const tz = process.env.CLINIC_TIMEZONE || "Asia/Manila";
        reviewVisitDate = new Date(visit.checked_in_at).toLocaleDateString("en-CA", { timeZone: tz });
        if (String(visit.status).toLowerCase() === "needs_review") {
          for (const body of procedureBodies) {
            if (body && !stringValue(body.treatmentDate, 10)) {
              body.treatmentDate = reviewVisitDate;
            }
          }
          if (!stringValue(req.body?.treatmentDate, 10)) {
            req.body.treatmentDate = reviewVisitDate;
          }
        }
      }
      const forCurrentVisit = Boolean(requestedCurrentVisit || queueEntryId);

      if (!appointmentId) {
        try {
          if (detail?.record) {
            const appointments = await clinicalPatients.listLinkedAppointments(db, detail.record, {
              limit: 100,
            });
            const treatmentDate =
              stringValue(procedureBodies[0]?.treatmentDate, 10) ||
              stringValue(req.body?.treatmentDate, 10) ||
              new Date().toISOString().slice(0, 10);
            const sameDay = appointments.find((appointment) => {
              const dateText =
                typeof appointment.date === "string"
                  ? appointment.date.slice(0, 10)
                  : appointment.date
                    ? new Date(appointment.date).toISOString().slice(0, 10)
                    : "";
              return dateText === treatmentDate;
            });
            if (sameDay) appointmentId = Number(sameDay.id) || null;
          }
        } catch (linkError) {
          console.warn("Dentist treatment appointment link skipped:", linkError.message);
        }
      }

      if (forCurrentVisit && !queueEntryId) {
        return res.status(400).json({
          message: "This patient does not have an active visit/check-in to attach procedures to.",
        });
      }

      let visitSequence = forCurrentVisit ? await clinicalPatients.nextVisitSequence(db, queueEntryId) : null;
      const visitTreatments = forCurrentVisit
        ? await clinicalPatients.listTreatmentsForVisit(db, { queueEntryId, appointmentId })
        : [];
      let hasInProgress = visitTreatments.some(
        (item) => String(item.status || "").toLowerCase() === "in_progress"
      );

      const inputs = procedureBodies.map((body, index) => {
        const requestedStatus = stringValue(body?.status, 40);
        let status = requestedStatus;
        if (!status && forCurrentVisit) {
          status = hasInProgress ? "planned" : "in_progress";
        }
        if (String(status || "").toLowerCase() === "in_progress") {
          hasInProgress = true;
        }
        const sequence = forCurrentVisit ? visitSequence + index : null;
        return {
          treatment: body?.treatment || body?.name,
          procedureDetails: body?.procedureDetails,
          diagnosisNotes: body?.diagnosisNotes || body?.diagnosis || body?.notes,
          durationMinutes: body?.durationMinutes,
          toothNumber: body?.toothNumber || body?.affectedTooth || body?.affectedTeeth,
          treatmentDate: body?.treatmentDate || req.body?.treatmentDate,
          status: status || "completed",
          notes: body?.diagnosisNotes || body?.diagnosis || body?.notes,
          dentistName,
          clinicLocation: body?.clinicLocation || req.body?.clinicLocation,
          coverageStatus: body?.coverageStatus,
          amountCharged: body?.amountCharged,
          amountPaid: 0,
          appointmentId,
          queueEntryId: forCurrentVisit ? queueEntryId : null,
          visitSequence: sequence,
          originatingBranchId: careBranchId,
          treatingDentistId: req.dentist.id,
        };
      });

      const rows =
        inputs.length === 1
          ? [await clinicalPatients.addClinicalTreatment(db, recordId, inputs[0], { id: req.dentist.id, role: "dentist" })]
          : await clinicalPatients.addClinicalTreatmentsBatch(db, recordId, inputs, {
              id: req.dentist.id,
              role: "dentist",
            });

      const started = rows.find((row) => String(row.status || "").toLowerCase() === "in_progress");
      if (started && queueEntryId) {
        await recordTreatmentStart(db, {
          patientUserId: detail?.record?.linkedUserId || null,
          appointmentId,
          queueEntryId,
          procedureType: started.treatment,
          dentistId: req.dentist?.id,
          treatmentId: started.id,
        });
        await markQueueServingStarted(db, queueEntryId);
      }

      await safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      scheduleApproachingQueueSms(req.branchAccess?.activeBranch?.id);

      for (const row of rows) {
        auditDentistTreatment(
          db,
          req,
          "Treatment Added",
          recordId,
          row,
          `Tooth: ${row.toothNumber || "—"}. Date: ${row.treatmentDate}.`
        );
      }

      const serialized = rows.map(serializeDentistTreatment);
      const count = serialized.length;
      return res.status(201).json({
        message:
          count === 1
            ? "Treatment record saved successfully. Dental chart updated from this treatment."
            : `${count} procedures saved together. Dental chart and queue estimates updated.`,
        treatment: serialized[0],
        treatments: serialized,
        chartSynced: serialized.some((row) => Boolean(row.toothNumber)),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({
          message: error.message,
          procedureIndex: error.procedureIndex,
        });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist treatment create error:", error.message);
      return res.status(500).json({ message: "Unable to save the treatment." });
    }
  });

  router.put("/patients/:id/treatments/:treatmentId", async (req, res) => {
    const recordId = numericId(req.params.id);
    const treatmentId = numericId(req.params.treatmentId);
    if (!recordId || !treatmentId) {
      return res
        .status(400)
        .json({ message: "A valid patient record ID and treatment ID are required." });
    }

    try {
      await openPatientChart(req, recordId);
      const row = await clinicalPatients.updateClinicalTreatment(
        db,
        recordId,
        treatmentId,
        {
          treatment: req.body?.treatment || req.body?.name,
          treatmentDate: req.body?.treatmentDate,
          diagnosisNotes: req.body?.diagnosisNotes ?? req.body?.diagnosis,
          toothNumber: req.body?.toothNumber ?? req.body?.affectedTooth ?? req.body?.affectedTeeth,
          durationMinutes: req.body?.durationMinutes,
          amountCharged: req.body?.amountCharged,
          status: req.body?.status,
          // Amount paid stays staff-owned and is deliberately not forwarded here.
        },
        { id: req.dentist.id, role: "dentist" }
      );

      auditDentistTreatment(db, req, "Treatment Edited", recordId, row, `Tooth: ${row.toothNumber || "—"}. Date: ${row.treatmentDate}. Chart recalculated.`);

      await safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      scheduleApproachingQueueSms(req.branchAccess?.activeBranch?.id);

      return res.json({
        message: "Treatment updated. Dental chart recalculated from the treatment history.",
        treatment: serializeDentistTreatment(row),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist treatment update error:", error.message);
      return res.status(500).json({ message: "Unable to update the treatment." });
    }
  });

  router.delete("/patients/:id/treatments/:treatmentId", async (req, res) => {
    const recordId = numericId(req.params.id);
    const treatmentId = numericId(req.params.treatmentId);
    if (!recordId || !treatmentId) {
      return res
        .status(400)
        .json({ message: "A valid patient record ID and treatment ID are required." });
    }

    try {
      await openPatientChart(req, recordId);
      const row = await clinicalPatients.deleteClinicalTreatment(
        db,
        recordId,
        treatmentId,
        { id: req.dentist.id, role: "dentist" }
      );

      auditDentistTreatment(db, req, "Treatment Deleted", recordId, row, `Tooth: ${row.toothNumber || "—"}. Chart recalculated from remaining treatments.`);

      await safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      scheduleApproachingQueueSms(req.branchAccess?.activeBranch?.id);

      return res.json({
        message: "Treatment deleted. Dental chart recalculated from the remaining treatments.",
        treatment: serializeDentistTreatment(row),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Dentist treatment delete error:", error.message);
      return res.status(500).json({ message: "Unable to delete the treatment." });
    }
  });

  router.get("/notifications", async (req, res) => {
    const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
    const scopeSql = req.branchAccess?.legacy
      ? ""
      : visibleNotificationSql("dentist_portal_notifications", branchId, branchId ? 2 : 0);
    const scopeParams = branchId ? [String(req.dentist.id), branchId] : [String(req.dentist.id)];
    try {
      const result = await db.query(
        `SELECT id, type, title, body, entity_type, entity_id, read_at, created_at
         FROM dentist_portal_notifications
         WHERE user_id = $1
         ${scopeSql}
         ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
         LIMIT 200`,
        scopeParams
      );
      const unread = await db.query(
        `SELECT COUNT(*)::int AS count
         FROM dentist_portal_notifications
         WHERE user_id = $1 AND read_at IS NULL
         ${scopeSql}`,
        scopeParams
      );
      return res.json({
        notifications: result.rows.map((notification) => ({
          id: notification.id,
          type: notification.type,
          title: notification.title,
          body: notification.body,
          entityType: notification.entity_type,
          entityId: notification.entity_id,
          read: Boolean(notification.read_at),
          createdAt: notification.created_at,
        })),
        unreadCount: Number(unread.rows[0]?.count || 0),
      });
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({
          message: "Dentist notifications are not available. Run npm run migrate:dentist-notifications.",
        });
      }
      console.error("Dentist notifications error:", error.message);
      return res.status(500).json({ message: "Unable to load notifications." });
    }
  });

  router.patch("/notifications/read-all", async (req, res) => {
    const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
    const scopeSql = req.branchAccess?.legacy
      ? ""
      : visibleNotificationSql("dentist_portal_notifications", branchId, branchId ? 2 : 0);
    const scopeParams = branchId ? [String(req.dentist.id), branchId] : [String(req.dentist.id)];
    try {
      const result = await db.query(
        `UPDATE dentist_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND read_at IS NULL
         ${scopeSql}`,
        scopeParams
      );
      return res.json({ markedRead: result.rowCount || 0 });
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({
          message: "Dentist notifications are not available. Run npm run migrate:dentist-notifications.",
        });
      }
      console.error("Dentist mark all notifications read error:", error.message);
      return res.status(500).json({ message: "Unable to update notifications." });
    }
  });

  router.patch("/notifications/:id/read", async (req, res) => {
    const notificationId = numericId(req.params.id);
    if (!notificationId) {
      return res.status(400).json({ message: "A valid notification is required." });
    }

    try {
      const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
      const scopeSql = req.branchAccess?.legacy
        ? ""
        : visibleNotificationSql("dentist_portal_notifications", branchId, branchId ? 3 : 0);
      const scopeParams = branchId
        ? [notificationId, String(req.dentist.id), branchId]
        : [notificationId, String(req.dentist.id)];
      const result = await db.query(
        `UPDATE dentist_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND user_id = $2
         ${scopeSql}
         RETURNING id`,
        scopeParams
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Notification not found." });
      }
      return res.json({ message: "Notification marked as read." });
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({
          message: "Dentist notifications are not available. Run npm run migrate:dentist-notifications.",
        });
      }
      console.error("Dentist notification update error:", error.message);
      return res.status(500).json({ message: "Unable to update the notification." });
    }
  });

  router.get("/profile", (req, res) => {
    const fullName = `Dr. ${`${req.dentist.first_name || ""} ${req.dentist.last_name || ""}`.trim()}`.trim();
    return res.json({
      profile: {
        id: req.dentist.id,
        firstName: req.dentist.first_name || "",
        lastName: req.dentist.last_name || "",
        fullName: fullName === "Dr." ? "Dentist" : fullName,
        email: req.dentist.email || "",
        phone: req.dentist.phone || "",
        role: "dentist",
        specialization: req.dentist.specialization || "",
        scheduleNotes: req.dentist.schedule_notes || "",
        catalogDentistId: req.dentist.catalog_dentist_id || null,
        licenseNumber: req.dentist.license_number || "",
        licenseVerified: req.dentist.license_verified === true,
        ptrNumber: req.dentist.ptr_number || "",
        professionalDesignation: req.dentist.professional_designation || "DMD",
        createdAt: req.dentist.created_at || null,
      },
    });
  });

  router.put("/profile", async (req, res) => {
    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);
    const specialization = stringValue(req.body?.specialization, 180) || "";
    const scheduleNotes = stringValue(req.body?.scheduleNotes, 2000) || "";
    const licenseNumber = stringValue(req.body?.licenseNumber, 80) || "";
    const ptrNumber = stringValue(req.body?.ptrNumber, 80) || "";
    const professionalDesignation = stringValue(req.body?.professionalDesignation, 40) || "DMD";

    if (!firstName || !lastName || !email || !phone) {
      return res.status(400).json({
        message: "Name, email address, and phone number are required.",
      });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const userResult = await client.query(
        `UPDATE users
         SET first_name = $1, last_name = $2, email = $3, phone = $4
         WHERE id = $5
           AND LOWER(role) = 'dentist'
         RETURNING id, first_name, last_name, email, phone, role, created_at`,
        [firstName, lastName, email, phone, req.dentist.id]
      );

      await client.query(
        `INSERT INTO admin_portal_dentist_profiles (
           user_id, specialization, schedule_notes, catalog_dentist_id,
           license_number, ptr_number, professional_designation
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET
           specialization = EXCLUDED.specialization,
           schedule_notes = EXCLUDED.schedule_notes,
           license_number = EXCLUDED.license_number,
           ptr_number = EXCLUDED.ptr_number,
           professional_designation = EXCLUDED.professional_designation,
           license_verified = CASE
             WHEN EXCLUDED.license_number IS DISTINCT FROM admin_portal_dentist_profiles.license_number THEN FALSE
             ELSE admin_portal_dentist_profiles.license_verified
           END,
           updated_at = CURRENT_TIMESTAMP`,
        [
          String(req.dentist.id),
          specialization || null,
          scheduleNotes || null,
          req.dentist.catalog_dentist_id || null,
          licenseNumber || null,
          ptrNumber || null,
          professionalDesignation || "DMD",
        ]
      );

      await client.query("COMMIT");
      transactionOpen = false;

      const profile = userResult.rows[0];
      return res.json({
        profile: {
          id: profile.id,
          firstName: profile.first_name || "",
          lastName: profile.last_name || "",
          fullName: `Dr. ${`${profile.first_name || ""} ${profile.last_name || ""}`.trim()}`.trim(),
          email: profile.email || "",
          phone: profile.phone || "",
          role: "dentist",
          specialization,
          scheduleNotes,
          catalogDentistId: req.dentist.catalog_dentist_id || null,
          licenseNumber,
          licenseVerified: licenseNumber && req.dentist.license_number === licenseNumber
            ? req.dentist.license_verified === true
            : false,
          ptrNumber,
          professionalDesignation,
          createdAt: profile.created_at || null,
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already registered.",
        });
      }
      console.error("Dentist profile update error:", error.message);
      return res.status(500).json({ message: "Unable to update the dentist profile." });
    } finally {
      client.release();
    }
  });

  router.get("/record-branches", async (_req, res) => {
    try {
      const result = await db.query(
        `SELECT id, name, branch_code FROM clinic_branches WHERE status = 'active' ORDER BY is_main DESC, name ASC`
      );
      return res.json({
        branches: result.rows.map((row) => ({ id: row.id, name: row.name, code: row.branch_code })),
      });
    } catch (error) {
      if (error.code === "42P01") return res.json({ branches: [] });
      return sendAccessError(res, error, "Unable to load branches.");
    }
  });

  router.post("/patients/:id/record-access", async (req, res) => {
    const recordId = numericId(req.params.id);
    if (!recordId) return res.status(400).json({ message: "A valid patient record ID is required." });
    try {
      const detail = await clinicalPatients.getClinicalRecord(db, recordId);
      if (!detail || detail.record.archived) {
        return res.status(404).json({ message: "Patient record not found." });
      }
      const result = await recordAccess.unlockOwnRecordAccess(db, req, {
        record: detail.record,
        licenseNumber: req.body?.licenseNumber,
        password: req.body?.password,
      });
      return res.json({
        message: "Restricted records are available for the permitted history.",
        expiresAt: result.expiresAt,
        minutes: result.minutes,
        grants: result.grants,
      });
    } catch (error) {
      return sendAccessError(res, error, "Unable to open restricted records.");
    }
  });

  router.post("/patients/:id/access-challenges", async (req, res) => {
    const recordId = numericId(req.params.id);
    if (!recordId) return res.status(400).json({ message: "A valid patient record ID is required." });
    try {
      const detail = await clinicalPatients.getClinicalRecord(db, recordId);
      if (!detail || detail.record.archived) {
        return res.status(404).json({ message: "Patient record not found." });
      }
      const challenge = await recordAccess.createChallenge(db, req, {
        record: detail.record,
        requestingBranchId: req.body?.requestingBranchId,
        originatingBranchId: req.body?.originatingBranchId,
        reason: req.body?.reason,
        scope: req.body?.scope,
      });
      return res.status(201).json({
        challenge: {
          id: challenge.id,
          approvalCode: challenge.approval_code,
          expiresAt: challenge.expires_at,
          patient: challenge.patient,
          requestingDentistId: challenge.requesting_dentist_id,
          requestingBranchId: challenge.requesting_branch_id,
          originatingBranchId: challenge.originating_branch_id,
          scope: challenge.scope,
          reason: challenge.reason,
        },
      });
    } catch (error) {
      return sendAccessError(res, error, "Unable to start record authorization.");
    }
  });

  router.get("/patients/:id/access-challenges/:challengeId", async (req, res) => {
    const recordId = numericId(req.params.id);
    const challengeId = numericId(req.params.challengeId);
    if (!recordId || !challengeId) return res.status(400).json({ message: "A valid authorization is required." });
    try {
      const challenge = await recordAccess.requesterChallengeStatus(db, req, { recordId, challengeId });
      return res.json({ challenge });
    } catch (error) {
      return sendAccessError(res, error, "Unable to load this authorization.");
    }
  });

  router.post("/access-challenges/:id/authorize", async (req, res) => {
    try {
      recordAccess.rejectSharedSessionAuthorize();
    } catch (error) {
      return sendAccessError(res, error, "Unable to authorize this access.");
    }
  });

  router.post("/patients/:id/access-requests", async (req, res) => {
    const recordId = numericId(req.params.id);
    if (!recordId) return res.status(400).json({ message: "A valid patient record ID is required." });
    try {
      const detail = await clinicalPatients.getClinicalRecord(db, recordId);
      if (!detail || detail.record.archived) {
        return res.status(404).json({ message: "Patient record not found." });
      }
      const request = await recordAccess.createRequest(db, req, {
        record: detail.record,
        requestingBranchId: req.body?.requestingBranchId,
        originatingBranchId: req.body?.originatingBranchId,
        reason: req.body?.reason,
        scope: req.body?.scope,
      });
      return res.status(201).json({
        request: {
          id: request.id,
          status: "Pending",
          createdAt: request.created_at,
        },
      });
    } catch (error) {
      return sendAccessError(res, error, "Unable to request record access.");
    }
  });

  router.get("/record-access-requests", async (req, res) => {
    if (req.dentist.can_approve_cross_branch_access !== true) {
      return res.status(403).json({ message: "You cannot review cross-branch record requests." });
    }
    try {
      const branches = await recordAccess.authorizedBranchIds(db, req.dentist.id);
      const result = await db.query(
        `SELECT id, clinical_record_id, requesting_dentist_id, requesting_branch_id,
                originating_branch_id, scope, status, created_at, reason
         FROM record_access_requests
         WHERE originating_branch_id::text = ANY($1::text[])
         ORDER BY created_at DESC
         LIMIT 100`,
        [branches]
      );
      return res.json({
        requests: result.rows.map((row) => ({
          id: row.id,
          patientRecordId: row.clinical_record_id,
          requesterId: row.requesting_dentist_id,
          requestingBranchId: row.requesting_branch_id,
          originatingBranchId: row.originating_branch_id,
          scope: row.scope,
          reason: row.reason,
          status: row.status,
          createdAt: row.created_at,
        })),
      });
    } catch (error) {
      return sendAccessError(res, error, "Unable to load record requests.");
    }
  });

  router.post("/record-access-requests/:id/decision", async (req, res) => {
    try {
      const result = await recordAccess.decideRequest(
        db,
        { ...req.dentist, role: "dentist" },
        req.params.id,
        String(req.body?.decision || "").toLowerCase()
      );
      return res.json({
        status: result.request.status,
        grant: result.grant
          ? { id: result.grant.id, status: result.grant.status, expiresAt: result.grant.expires_at }
          : null,
      });
    } catch (error) {
      return sendAccessError(res, error, "Unable to decide the record request.");
    }
  });

  return router;
}

module.exports = {
  createDentistPortalRouter,
  requireDentistAccount,
  dentistScopeClause,
  displayQueueStatus,
};
