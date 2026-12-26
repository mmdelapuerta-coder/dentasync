"use strict";

const crypto = require("crypto");
const path = require("path");
const bcrypt = require("bcrypt");
const express = require("express");
const clinicalPatients = require("../services/clinicalPatients");
const patientData = require("../services/patientData");
const { writeAdminAudit } = require("../services/adminAudit");
const staffCheckIn = require("../services/staffCheckIn");
const staffWalkInQr = require("../services/staffWalkInQr");
const { insertPatientNotification } = require("../services/patientPortalNotifications");
const staffRfidEvents = require("../services/staffRfidEvents");
const rfidScanErrors = require("../services/rfidScanErrors");
const { safeRollback, logCheckInFailure, checkInFailureResponse } = require("../services/postgresTxn");
const {
  safeRecalculateQueueWaitEstimates,
  staffWaitEstimate,
  waitEstimateFromRow,
} = require("../services/queueWaitPrediction");
const { markQueueServingStarted, recordTreatmentComplete } = require("../services/treatmentDuration");
const { attachDentalAuthorizationRoutes } = require("./dentalAuthorization");
const { attachPrescriptionRoutes } = require("./prescriptions");
const { attachStaffClinicalMutations } = require("./staffClinicalMutations");
const { attachClinicalDocumentRoutes } = require("./clinicalDocumentRoutes");
const medicalDocuments = require("../services/medicalDocuments");
const { updatePasswordHash } = require("../services/sessionRevocation");
const branchAccess = require("../services/branchAccess");
const {
  visibleNotificationSql: appointmentNotificationSql,
  staffPrescriptionNoticeSql,
} = require("../services/branchNotificationScope");

function visibleNotificationSql(alias, branchId, paramIndex) {
  return `${appointmentNotificationSql(alias, branchId, paramIndex)} ${staffPrescriptionNoticeSql(alias, branchId, paramIndex)}`;
}
const recordAccess = require("../services/recordAccess");
const branchCheckIn = require("../services/branchCheckIn");
const dashboardOps = require("../services/dashboardOps");
const hmoVerification = require("../services/hmoVerification");
const { isClosedDayQueueStatus, CLOSED_DAY_STATUS_SQL } = require("../services/queueStatuses");
const { recordQueueStatusEvent } = require("../services/queueStatusHistory");
const appointmentBookingServices = require("../services/appointmentBookingServices");
const appointmentLifecycle = require("../services/appointmentLifecycle");

const QUEUE_STATUS_MAP = {
  checked_in: "checked_in",
  waiting: "waiting",
  preparing: "preparing",
  called: "preparing",
  skipped: "no_show",
  in_chair: "dentist",
  dentist: "dentist",
  in_treatment: "dentist",
  completed: "completed",
  no_show: "no_show",
};
const APPOINTMENT_ACTIONS = new Set(["approve", "confirm", "deny", "cancel", "reschedule"]);
const PAYMENT_STATUSES = new Set(["pending", "partially_paid", "paid", "cancelled"]);
const HMO_VERIFICATION_STATUSES = new Set([
  "pending_verification",
  "verified",
  "rejected",
  "not_applicable",
]);
const NOTIFICATION_ACTION_STATUSES = new Set(["pending", "in_progress", "completed"]);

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

function isTime(value) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) {
    return false;
  }

  const [hours, minutes] = value.split(":").map(Number);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function isTodayOrLater(value) {
  return isIsoDate(value) && value >= new Date().toISOString().slice(0, 10);
}

function numericId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function count(row, key) {
  return Number.parseInt(row?.[key] || "0", 10);
}

function displayQueueStatus(status) {
  if (status === "dentist") return "in_chair";
  if (status === "cancelled") return "cancelled";
  if (status === "not_served") return "not_served";
  if (status === "needs_review") return "needs_review";
  return status;
}

function schedulePart(value, length) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    if (length === 5) {
      return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
    }
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${value.getFullYear()}-${month}-${day}`;
  }
  return String(value ?? "").slice(0, length);
}

function appointmentNoticeChanged(previous, saved) {
  return (
    String(previous.status) !== String(saved.status) ||
    schedulePart(previous.appointment_date, 10) !== schedulePart(saved.appointment_date, 10) ||
    schedulePart(previous.appointment_time, 5) !== schedulePart(saved.appointment_time, 5)
  );
}

function mapCheckIn(row) {
  const completed =
    row.status === "completed" ||
    row.status === "cancelled" ||
    row.status === "no_show" ||
    row.status === "not_served" ||
    row.status === "needs_review";
  return {
    id: row.id,
    checkInId: staffCheckIn.padCheckInId(row.id),
    token: row.token,
    queueNumber: row.token || (row.position != null ? `A-${String(row.position).padStart(3, "0")}` : null),
    position: row.position,
    timestamp: row.checked_in_at,
    completedAt: completed ? row.updated_at || null : null,
    patientUserId: row.patient_id,
    patientId: row.clinic_patient_id || row.patient_id,
    clinicPatientId: row.clinic_patient_id || null,
    patientName: row.patient_name || "Patient",
    patientPhone: row.patient_phone || null,
    appointment: {
      id: row.appointment_id,
      treatment: row.service_name || "Dental visit",
      dentist: row.dentist_name || "Unassigned",
      date: row.appointment_date || null,
      time: row.appointment_time || null,
    },
    status: displayQueueStatus(row.status),
    checkInMethod: row.check_in_method || null,
    visitType: appointmentLifecycle.visitTypeFromAppointment({
      service_name: row.service_name,
      notes: row.notes,
      dentist_id: row.dentist_id,
      visit_origin: row.visit_origin,
    }),
    visitTypeLabel: appointmentLifecycle.visitTypeLabel(
      appointmentLifecycle.visitTypeFromAppointment({
        service_name: row.service_name,
        notes: row.notes,
        dentist_id: row.dentist_id,
        visit_origin: row.visit_origin,
      })
    ),
    waitMinutes: Number(row.estimated_wait_minutes || 0),
    estimatedDurationMinutes:
      row.wait_estimate_duration_minutes != null ? Number(row.wait_estimate_duration_minutes) : null,
    waitEstimate: staffWaitEstimate(waitEstimateFromRow(row)),
    procedures: (row.procedures || []).map((procedure) => ({
      id: procedure.id,
      name: procedure.treatment || procedure.name,
      status: procedure.status,
      toothNumber: procedure.toothNumber || null,
      diagnosis: procedure.diagnosis || procedure.diagnosisNotes || null,
      durationMinutes: procedure.durationMinutes || null,
    })),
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
    patientEmail: row.patient_email || null,
    treatment: row.service_name,
    service: row.service_name,
    services: row.services || [],
    durationMinutes: Number(row.duration_minutes) || null,
    dentistId: row.dentist_id,
    dentist: row.dentist_name,
    date: row.appointment_date,
    time: row.appointment_time,
    queueHoldReason: row.appointment_time
      ? null
      : "No confirmed time. This visit stays out of the queue until staff confirm a time with the patient.",
    location: row.clinic_location,
    status: row.status,
    notes: row.notes || "",
    coverageType: row.coverage_type || null,
    hmoProvider: row.hmo_provider || null,
    hmoMemberNumber: row.hmo_member_number || null,
    hmoCompanyName: row.hmo_company_name || null,
    hmoBirthDate: row.hmo_birth_date || null,
    hmoVerificationStatus: row.hmo_verification_status || "not_applicable",
    estimatedCost: row.estimated_cost != null ? Number(row.estimated_cost) : null,
    createdAt: row.created_at,
    visitType: appointmentLifecycle.visitTypeFromAppointment(row),
    visitTypeLabel: appointmentLifecycle.visitTypeLabel(appointmentLifecycle.visitTypeFromAppointment(row)),
  };
}

function mapInvoice(row) {
  return {
    id: row.id,
    invoiceCode: row.invoice_code,
    patientUserId: row.patient_user_id || null,
    patientName: row.patient_name,
    patientPhone: row.patient_phone || null,
    appointmentId: row.appointment_id || null,
    branchId: row.branch_id != null ? Number(row.branch_id) : null,
    serviceName: row.service_name,
    amount: Number(row.amount || 0),
    amountPaid: Number(row.amount_paid || 0),
    paymentStatus: row.payment_status,
    notes: row.notes || "",
    createdBy: row.created_by || null,
    createdByName: row.created_by_name || null,
    invoiceDate: row.invoice_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isMissingRelation(error) {
  return error?.code === "42P01" || error?.code === "42703";
}

async function ensureInvoiceBranchColumn(db) {
  try {
    await db.query(`ALTER TABLE staff_portal_invoices ADD COLUMN IF NOT EXISTS branch_id BIGINT`);
  } catch (error) {
    if (error?.code === "42P01") return;
    throw error;
  }
}

function invoiceAtBranchSql(alias, paramIndex) {
  return `(
    ${alias}.branch_id = $${paramIndex}
    OR (
      ${alias}.branch_id IS NULL
      AND ${alias}.appointment_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM patient_portal_appointments AS appointment
        WHERE appointment.id = ${alias}.appointment_id
          AND appointment.branch_id = $${paramIndex}
      )
    )
  )`;
}

async function assertOperationalAtStaffBranch(db, { appointmentId, queueEntryId, branchId }) {
  if (appointmentId) {
    const result = await db.query(
      `SELECT id FROM patient_portal_appointments WHERE id = $1 AND branch_id = $2 LIMIT 1`,
      [appointmentId, branchId]
    );
    if (!result.rows.length) {
      const error = new Error("That record is not available at this branch.");
      error.status = 403;
      throw error;
    }
  }
  if (!queueEntryId) return;
  try {
    const result = await db.query(
      `SELECT id FROM patient_portal_queue_entries WHERE id = $1 AND branch_id = $2 LIMIT 1`,
      [queueEntryId, branchId]
    );
    if (!result.rows.length) {
      const error = new Error("That record is not available at this branch.");
      error.status = 403;
      throw error;
    }
  } catch (error) {
    if (error.status) throw error;
    const result = await db.query(
      `SELECT queue.id
       FROM patient_portal_queue_entries AS queue
       LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
       WHERE queue.id = $1
         AND appointment.branch_id = $2
       LIMIT 1`,
      [queueEntryId, branchId]
    );
    if (!result.rows.length) {
      const error = new Error("That record is not available at this branch.");
      error.status = 403;
      throw error;
    }
  }
}

function invoiceCode() {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `INV-${stamp}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function mapPatient(row) {
  return {
    id: row.id,
    firstName: row.first_name || "",
    lastName: row.last_name || "",
    fullName: row.patient_name || `${row.first_name || ""} ${row.last_name || ""}`.trim(),
    email: row.email || "",
    phone: row.phone || "",
    lastVisit: row.last_visit || null,
    status: (row.account_status || "active").toLowerCase(),
    verified: Boolean(row.is_verified),
  };
}

function csvCell(value) {
  const normalized = value === null || value === undefined ? "" : String(value);
  return `"${normalized.replaceAll('"', '""')}"`;
}

async function runWithoutAborting(client, work) {
  await client.query("SAVEPOINT optional_side_effect");
  try {
    await work();
    try {
      await client.query("RELEASE SAVEPOINT optional_side_effect");
    } catch (releaseError) {
      await client.query("ROLLBACK TO SAVEPOINT optional_side_effect");
      console.warn("Optional queue update was rolled back:", releaseError.message);
    }
  } catch (error) {
    try {
      await client.query("ROLLBACK TO SAVEPOINT optional_side_effect");
    } catch (rollbackError) {
      console.warn("Optional queue update could not be isolated:", rollbackError.message);
    }
    console.warn("Optional queue update skipped:", error.message);
  }
}

async function notifyPatient(client, payload) {
  try {
    await insertPatientNotification(client, payload);
  } catch (error) {
    // Keep the operational update available while a rolling deployment is
    // waiting for the patient portal migration.
    if (error.code !== "42P01") {
      throw error;
    }
  }
}

function requireStaffAccount(db) {
  return async (req, res, next) => {
    const tokenUserId = req.user?.id;
    if (!tokenUserId) {
      return res.status(401).json({ message: "A valid staff session is required." });
    }

    try {
      const result = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, is_verified
         FROM users
         WHERE id = $1
           AND LOWER(role) = 'staff'
           AND is_verified = TRUE
           AND COALESCE(is_archived, FALSE) = FALSE
           AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')
         LIMIT 1`,
        [String(tokenUserId)]
      );

      if (!result.rows.length) {
        return res.status(403).json({
          message: "This dashboard is available to active staff accounts only.",
        });
      }

      // The database record is the authorization source of truth. The JWT's
      // role claim is never used to grant staff portal access.
      req.staff = result.rows[0];
      return next();
    } catch (error) {
      console.error("Staff authorization error:", error.message);
      return res.status(500).json({ message: "Unable to validate staff access." });
    }
  };
}

function createStaffPortalRouter({
  db,
  authenticateToken,
  passwordResetService,
  notifyStaff = async () => {},
  notifyDentist = async () => {},
  clinicSms = null,
  prescriptionUploadDirectory,
}) {
  const router = express.Router();

  function scheduleApproachingQueueSms(branchId) {
    if (!clinicSms?.processApproachingQueueSms) return;
    Promise.resolve(clinicSms.processApproachingQueueSms({ branchId: branchId || null })).catch((error) =>
      console.warn("Approaching-turn SMS check failed:", error.message)
    );
  }

  router.use(authenticateToken, requireStaffAccount(db), branchAccess.attachBranchAccess(db, "staff"));

  router.get("/branch-context", (req, res) => {
    res.json(branchAccess.publicContext(req.branchAccess));
  });
  attachDentalAuthorizationRoutes(router, { db, role: "staff" });
  attachPrescriptionRoutes(router, {
    db,
    role: "staff",
    uploadDirectory: prescriptionUploadDirectory,
  });

  router.get("/dashboard", async (req, res) => {
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        date: require("../services/clinicSchedule").clinicTodayYmd(),
        clinicDate: require("../services/clinicSchedule").clinicTodayYmd(),
        timezone: dashboardOps.clinicTimezone(),
        serverTime: new Date().toISOString(),
        metrics: {
          todaysAppointments: 0,
          bookedToday: 0,
          todayCheckIns: 0,
          checkedIn: 0,
          waiting: 0,
          waitingQueue: 0,
          inTreatment: 0,
          activeQueue: 0,
          completedToday: 0,
          noShowToday: 0,
          pendingRequests: 0,
          pendingHmoVerification: 0,
          unreadNotifications: 0,
        },
        todaysActivity: [],
        schedulePreview: [],
      });
    }
    try {
      const [floor, schedulePreview, unreadResult, activityResult] = await Promise.all([
        dashboardOps.loadFloorMetrics(db, { branchId }),
        dashboardOps.loadSchedulePreview(db, { branchId }),
        db.query(
          `SELECT COUNT(*) AS count
           FROM staff_portal_notifications
           WHERE user_id = $1 AND read_at IS NULL
           ${visibleNotificationSql("staff_portal_notifications", branchId, 2)}`,
          [String(req.staff.id), branchId]
        ),
        db.query(
          `SELECT
             queue.id AS queue_entry_id,
             queue.token,
             queue.position,
             queue.status AS queue_status,
             queue.checked_in_at,
             appointment.id AS appointment_id,
             appointment.service_name,
             appointment.dentist_name,
             appointment.appointment_time,
             appointment.status AS appointment_status,
             patient.id AS patient_id,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           LEFT JOIN patient_portal_queue_entries AS queue
             ON queue.appointment_id = appointment.id
            AND ${dashboardOps.clinicQueueTodaySql("queue")}
           WHERE ${dashboardOps.appointmentTodaySql("appointment")}
             AND appointment.branch_id = $1
           ORDER BY appointment.appointment_time ASC NULLS LAST, appointment.id ASC
           LIMIT 80`,
          [branchId]
        ),
      ]);

      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        date: floor.clinicDate,
        clinicDate: floor.clinicDate,
        timezone: floor.timezone,
        serverTime: new Date().toISOString(),
        metrics: {
          todaysAppointments: floor.bookedToday,
          bookedToday: floor.bookedToday,
          todayCheckIns: floor.checkedIn,
          checkedIn: floor.checkedIn,
          waiting: floor.waiting,
          waitingQueue: floor.waiting,
          inTreatment: floor.inTreatment,
          activeQueue: floor.waiting,
          completedToday: floor.completedToday,
          noShowToday: floor.noShowToday,
          pendingRequests: floor.pendingRequests,
          pendingHmoVerification: floor.pendingHmoVerification,
          unreadNotifications: count(unreadResult.rows[0], "count"),
        },
        schedulePreview,
        todaysActivity: activityResult.rows.map((row) => ({
          queueEntryId: row.queue_entry_id || null,
          queueNumber: row.token || (row.position != null ? `#${row.position}` : "—"),
          patientId: row.patient_id,
          patientName: row.patient_name || "Patient",
          appointmentId: row.appointment_id,
          appointmentTime: row.appointment_time,
          timeLabel: row.appointment_time ? String(row.appointment_time).slice(0, 5) : "Date only",
          service: row.service_name || "Dental visit",
          dentist: row.dentist_name || "Unassigned",
          checkInStatus: row.queue_status ? displayQueueStatus(row.queue_status) : "not_checked_in",
          appointmentStatus: row.appointment_status,
        })),
      });
    } catch (error) {
      console.error("Staff dashboard error:", error.message);
      return res.status(500).json({ message: "Unable to load the staff dashboard." });
    }
  });

  router.get("/check-ins", async (req, res) => {
    if (!req.branchAccess?.activeBranch) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        updatedAt: new Date().toISOString(),
        checkIns: [],
      });
    }
    try {
      const { filter, rows } = await staffCheckIn.listCheckInLog(db, req.query || {}, {
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      return res.json({
        updatedAt: new Date().toISOString(),
        range: filter.range,
        label: filter.label,
        subtitle: filter.subtitle,
        emptyDetail: filter.emptyDetail,
        date: filter.date || null,
        month: filter.month || null,
        year: filter.year || null,
        timezone: filter.timezone,
        checkIns: rows.map(mapCheckIn),
      });
    } catch (error) {
      console.error("Staff check-in log error:", error.message);
      return res.status(500).json({ message: "Unable to load the check-in log." });
    }
  });

  router.post("/check-ins/:id/restore", async (req, res) => {
    const sourceQueueId = numericId(req.params.id);
    if (!sourceQueueId) {
      return res.status(400).json({ message: "Choose a check-in record to restore." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_portal_queue'))");

      const restored = await staffCheckIn.restoreCheckInFromHistory(client, {
        sourceQueueId,
        staff: req.staff,
        notifyClinicStaff: notifyStaff,
        notifyClinicDentists: notifyDentist,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });

      await client.query("COMMIT");
      transactionOpen = false;

      if (!restored.alreadyCheckedIn && clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId: restored.appointment.user_id,
            queueEntry: restored.queueEntry,
            actorRole: "staff",
            actorId: req.staff?.id,
          })
          .catch((smsError) => console.warn("Staff restore check-in SMS failed:", smsError.message));
      }

      return res.status(restored.alreadyCheckedIn ? 200 : 201).json({
        message: restored.alreadyCheckedIn
          ? "Patient already has an active check-in today."
          : "Restored as a new check-in for today. The original record was not changed.",
        restored: true,
        alreadyCheckedIn: Boolean(restored.alreadyCheckedIn),
        walkInCreated: Boolean(restored.walkInCreated),
        source: {
          id: restored.source.id,
          checkInId: staffCheckIn.padCheckInId(restored.source.id),
          token: restored.source.token,
          timestamp: restored.source.checked_in_at,
          status: displayQueueStatus(restored.source.status),
        },
        verified: true,
        patient: {
          id: restored.appointment.user_id,
          fullName: restored.appointment.patient_name || "Patient",
        },
        appointment: {
          id: restored.appointment.id,
          service: restored.appointment.service_name,
          dentist: restored.appointment.dentist_name,
          date: restored.appointment.appointment_date,
          time: restored.appointment.appointment_time,
          status: "checked_in",
        },
        queue: {
          id: restored.queueEntry.id,
          token: restored.queueEntry.token,
          queueNumber: restored.queueEntry.token,
          position: restored.queueEntry.position,
          status: displayQueueStatus(restored.queueEntry.status),
          waitMinutes: Number(restored.queueEntry.estimated_wait_minutes || 0),
          checkedInAt: restored.queueEntry.checked_in_at || new Date().toISOString(),
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      const status = error.status || (error.message?.includes("not found") ? 404 : 500);
      console.error("Staff restore check-in error:", error.message);
      return res.status(status).json({
        message: error.message || "Unable to restore this check-in.",
      });
    } finally {
      client.release();
    }
  });

  router.get("/queue", async (req, res) => {
    if (!req.branchAccess?.activeBranch) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        updatedAt: new Date().toISOString(),
        queue: [],
      });
    }
    try {
      const result = await db.query(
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
           queue.check_in_method,
           queue.appointment_id,
           appointment.service_name,
           appointment.notes,
           appointment.dentist_id,
           appointment.dentist_name,
           appointment.appointment_date,
           appointment.appointment_time,
           patient.id AS patient_id,
           patient.phone AS patient_phone,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name
         FROM patient_portal_queue_entries AS queue
         JOIN users AS patient ON patient.id::text = queue.user_id
         LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
         WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
           AND queue.branch_id = $1
           ${
             dashboardOps.queueStatusSql("queue", stringValue(req.query.status, 40)?.toLowerCase())
               ? `AND ${dashboardOps.queueStatusSql("queue", stringValue(req.query.status, 40)?.toLowerCase())}`
               : `AND queue.status NOT IN ${CLOSED_DAY_STATUS_SQL}`
           }
         ORDER BY
           CASE WHEN queue.status IN ('completed', 'no_show') THEN 1 ELSE 0 END,
           ${branchCheckIn.QUEUE_ORDER_SQL}`,
        [req.branchAccess.activeBranch.id]
      );
      const grouped = await clinicalPatients.listTreatmentsForQueueEntries(
        db,
        result.rows.map((row) => row.id)
      );
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        updatedAt: new Date().toISOString(),
        queue: result.rows.map((row) =>
          mapCheckIn({ ...row, procedures: grouped.get(Number(row.id)) || [] })
        ),
      });
    } catch (error) {
      if (error.code === "42703") {
        try {
          const result = await db.query(
            `SELECT
               queue.id,
               queue.token,
               queue.position,
               queue.status,
               queue.estimated_wait_minutes,
               queue.checked_in_at,
               queue.appointment_id,
               appointment.service_name,
               appointment.dentist_name,
               appointment.appointment_date,
               appointment.appointment_time,
               patient.id AS patient_id,
               patient.phone AS patient_phone,
               CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name
             FROM patient_portal_queue_entries AS queue
             JOIN users AS patient ON patient.id::text = queue.user_id
             LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
             WHERE DATE(queue.checked_in_at) = CURRENT_DATE
           AND appointment.branch_id = $1
           AND queue.status NOT IN ${CLOSED_DAY_STATUS_SQL}
             ORDER BY
               CASE WHEN queue.status IN ('completed', 'no_show') THEN 1 ELSE 0 END,
               queue.position ASC`,
            [req.branchAccess.activeBranch.id]
          );
          const grouped = await clinicalPatients.listTreatmentsForQueueEntries(
            db,
            result.rows.map((row) => row.id)
          );
          return res.json({
            ...branchAccess.publicContext(req.branchAccess),
            updatedAt: new Date().toISOString(),
            queue: result.rows.map((row) =>
              mapCheckIn({ ...row, procedures: grouped.get(Number(row.id)) || [] })
            ),
          });
        } catch (fallbackError) {
          console.error("Staff queue error:", fallbackError.message);
          return res.status(500).json({ message: "Unable to load the live queue." });
        }
      }
      console.error("Staff queue error:", error.message);
      return res.status(500).json({ message: "Unable to load the live queue." });
    }
  });

  router.patch("/queue/:id", async (req, res) => {
    const queueId = numericId(req.params.id);
    const submittedStatus = stringValue(req.body?.status, 40)?.toLowerCase();
    const databaseStatus = QUEUE_STATUS_MAP[submittedStatus];
    const suppliedWait = req.body?.waitMinutes;
    const waitMinutes =
      suppliedWait === undefined || suppliedWait === null || suppliedWait === ""
        ? null
        : Number.parseInt(suppliedWait, 10);

    if (!queueId || !databaseStatus) {
      return res.status(400).json({ message: "Choose a valid queue status." });
    }
    if (waitMinutes !== null && (!Number.isInteger(waitMinutes) || waitMinutes < 0 || waitMinutes > 720)) {
      return res.status(400).json({ message: "Wait time must be between 0 and 720 minutes." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const currentResult = await client.query(
        `SELECT id, user_id, appointment_id, token, position, status, estimated_wait_minutes, branch_id
         FROM patient_portal_queue_entries
         WHERE id = $1
           AND branch_id = $2
         FOR UPDATE`,
        [queueId, req.branchAccess.activeBranch.id]
      );
      const current = currentResult.rows[0];
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Queue entry not found." });
      }
      if (isClosedDayQueueStatus(current.status) || isClosedDayQueueStatus(databaseStatus)) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "Closed-day visits cannot be changed from Queue Management. Dentists finalize Needs Review encounters in the Dentist Queue.",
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

      const updatedResult = await client.query(
        `UPDATE patient_portal_queue_entries
         SET status = $1,
             estimated_wait_minutes = COALESCE($2, estimated_wait_minutes),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3
          RETURNING *`,
        [databaseStatus, waitMinutes, queueId]
      );
      await recordQueueStatusEvent(client, {
        queueEntryId: queueId,
        fromStatus: current.status,
        toStatus: databaseStatus,
        actorId: req.staff?.id,
        actorRole: "staff",
      });

      if (current.appointment_id) {
        const appointmentStatus =
          databaseStatus === "completed"
            ? "completed"
            : databaseStatus === "no_show"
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
              actorRole: "staff",
              actorId: req.staff?.id,
              sendImmediate: false,
            })
            .catch((smsError) => console.warn("Appointment reminder cancel failed:", smsError.message));
        }
      }

      const savedQueueStatus = updatedResult.rows[0].status;
      if (savedQueueStatus !== current.status) {
        const patientMessage =
          savedQueueStatus === "completed"
            ? "Your visit has been marked as completed. Thank you for visiting Amethyst Dental."
            : savedQueueStatus === "no_show"
              ? "Your appointment was marked as a no-show. Please contact the clinic if this is incorrect."
              : `Your queue status is now ${displayQueueStatus(savedQueueStatus).replaceAll("_", " ")}.`;
        await notifyPatient(client, {
          userId: current.user_id,
          type: "queue",
          title: "Queue status updated",
          body: patientMessage,
          entityType: "queue",
          entityId: current.id,
        });
      }

      if (databaseStatus === "dentist") {
        await markQueueServingStarted(client, queueId);
      }
      if (databaseStatus === "completed" || databaseStatus === "no_show") {
        await recordTreatmentComplete(client, {
          patientUserId: current.user_id,
          appointmentId: current.appointment_id,
          queueEntryId: queueId,
        });
      }
      await runWithoutAborting(client, () =>
        safeRecalculateQueueWaitEstimates(client, {
          fromPosition: current.position,
          branchId: current.branch_id || req.branchAccess?.activeBranch?.id || null,
        })
      );

      await client.query("COMMIT");
      transactionOpen = false;

      if (clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId: current.user_id,
            queueEntry: updatedResult.rows[0],
            actorRole: "staff",
            actorId: req.staff?.id,
          })
          .catch((smsError) => console.warn("Queue SMS failed:", smsError.message));
      }
      scheduleApproachingQueueSms(current.branch_id || req.branchAccess?.activeBranch?.id);

      return res.json({
        queueEntry: {
          id: updatedResult.rows[0].id,
          token: updatedResult.rows[0].token,
          position: updatedResult.rows[0].position,
          status: displayQueueStatus(updatedResult.rows[0].status),
          waitMinutes: Number(updatedResult.rows[0].estimated_wait_minutes || 0),
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Staff queue update error:", error.message);
      return res.status(500).json({ message: "Unable to update the queue entry." });
    } finally {
      client.release();
    }
  });

  router.get("/rfid-lookup", async (req, res) => {
    const rfidTag =
      staffCheckIn.stringValue(req.query.rfidTag, 120) ||
      staffCheckIn.stringValue(req.query.tag, 120) ||
      staffCheckIn.stringValue(req.query.code, 120);
    if (!rfidTag) {
      return res.status(400).json({ message: "Tap a patient RFID card to look up the appointment." });
    }

    const client = await db.connect();
    try {
      const patient = await staffCheckIn.findPatient(client, { rfidTag });
      if (!patient) {
        return res.status(404).json({
          message: rfidScanErrors.RFID_UNASSIGNED_MESSAGE,
          errorCode: rfidScanErrors.RFID_ERROR_CODES.UNASSIGNED,
        });
      }

      const rows = await staffCheckIn.findAppointmentsForRfidLookup(
        client,
        patient.id,
        req.branchAccess?.activeBranch?.id || null
      );
      const branchScoped = req.branchAccess?.activeBranch?.id
        ? rows
        : [];
      const appointments = branchScoped.map(mapAppointment);
      const primary = appointments[0] || null;

      return res.json({
        message: primary
          ? "Patient appointment found from RFID tap."
          : "Patient found, but no active appointment is available.",
        patient: {
          id: patient.id,
          fullName: `${patient.first_name || ""} ${patient.last_name || ""}`.trim() || "Patient",
          email: patient.email || null,
          phone: patient.phone || null,
          verified: Boolean(patient.is_verified),
          rfidTag,
        },
        appointment: primary,
        appointments,
      });
    } catch (error) {
      console.error("Staff RFID appointment lookup error:", error.message);
      return res.status(500).json({ message: "Unable to look up the appointment from RFID." });
    } finally {
      client.release();
    }
  });

  router.get("/appointments", async (req, res) => {
      const tab = stringValue(req.query.tab, 40)?.toLowerCase() || "today";
    const when = stringValue(req.query.when, 40)?.toLowerCase();
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        tab,
        appointments: [],
        todayAppointments: [],
        pendingRequests: [],
      });
    }
    try {
      let whereSql = "TRUE";
      if (tab === "pending") {
        whereSql = `appointment.status = 'pending'`;
      } else if (tab === "confirmed") {
        whereSql = `appointment.status = 'confirmed'`;
      } else if (tab === "today") {
        whereSql = `${dashboardOps.appointmentTodaySql("appointment")} AND appointment.status NOT IN ('cancelled', 'no_show')`;
      } else if (tab === "completed") {
        whereSql = `appointment.status = 'completed'`;
        if (when === "today") {
          whereSql += ` AND ${dashboardOps.appointmentTodaySql("appointment")}`;
        }
      } else if (tab === "no_show") {
        whereSql = `appointment.status = 'no_show' AND ${dashboardOps.appointmentTodaySql("appointment")}`;
      } else if (tab === "hmo") {
        whereSql = `LOWER(COALESCE(appointment.coverage_type, '')) = 'hmo'
          AND appointment.hmo_verification_status = 'pending_verification'
          AND appointment.status NOT IN ('cancelled')`;
      } else if (tab === "cancelled") {
        whereSql = `appointment.status IN ('cancelled', 'no_show')`;
      } else if (tab === "all") {
        whereSql = "TRUE";
      }

      const [listResult, todayResult, pendingResult] = await Promise.all([
        db.query(
          `SELECT
             appointment.*,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone,
             patient.email AS patient_email
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE ${whereSql}
             AND appointment.branch_id = $1
           ORDER BY appointment.appointment_date DESC, appointment.appointment_time DESC
           LIMIT 200`,
          [branchId]
        ),
        db.query(
          `SELECT
             appointment.*,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone,
             patient.email AS patient_email
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE ${dashboardOps.appointmentTodaySql("appointment")}
             AND appointment.status IN ('confirmed', 'checked_in', 'completed', 'pending')
             AND appointment.branch_id = $1
           ORDER BY appointment.appointment_time ASC`,
          [branchId]
        ),
        db.query(
          `SELECT
             appointment.*,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             patient.phone AS patient_phone,
             patient.email AS patient_email
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE appointment.status = 'pending'
             AND appointment.branch_id = $1
           ORDER BY appointment.appointment_date ASC, appointment.appointment_time ASC
           LIMIT 100`,
          [branchId]
        ),
      ]);

      return res.json({
        tab,
        appointments: (await appointmentBookingServices.decorateRows(db, listResult.rows)).map(mapAppointment),
        todayAppointments: (await appointmentBookingServices.decorateRows(db, todayResult.rows)).map(mapAppointment),
        pendingRequests: (await appointmentBookingServices.decorateRows(db, pendingResult.rows)).map(mapAppointment),
      });
    } catch (error) {
      console.error("Staff appointments error:", error.message);
      return res.status(500).json({ message: "Unable to load appointments." });
    }
  });

  router.get("/appointments/:id", async (req, res) => {
    const appointmentId = numericId(req.params.id);
    if (!appointmentId) {
      return res.status(400).json({ message: "A valid appointment ID is required." });
    }
    try {
      const result = await db.query(
        `SELECT
           appointment.*,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
           patient.phone AS patient_phone,
           patient.email AS patient_email,
           patient.date_of_birth AS patient_dob,
           profile.company_name,
           profile.birth_date
         FROM patient_portal_appointments AS appointment
         JOIN users AS patient ON patient.id::text = appointment.user_id
         LEFT JOIN patient_portal_profiles AS profile ON profile.user_id = appointment.user_id
         WHERE appointment.id = $1
           AND appointment.branch_id = $2
         LIMIT 1`,
        [appointmentId, req.branchAccess.activeBranch.id]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Appointment not found." });
      }
      const [row] = await appointmentBookingServices.decorateRows(db, result.rows);
      const reminders = clinicSms?.listReminders
        ? await clinicSms.listReminders(appointmentId).catch(() => [])
        : [];
      const smsLogs = clinicSms?.listSmsLogs
        ? await clinicSms.listSmsLogs({ appointmentId, limit: 20 }).catch(() => [])
        : [];
      return res.json({
        appointment: {
          ...mapAppointment(row),
          companyName: row.company_name || null,
          birthDate: row.birth_date || row.patient_dob || null,
          smsReminders: reminders,
          smsLogs,
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        try {
          const fallback = await db.query(
            `SELECT
               appointment.*,
               CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
               patient.phone AS patient_phone,
               patient.email AS patient_email
             FROM patient_portal_appointments AS appointment
             JOIN users AS patient ON patient.id::text = appointment.user_id
             WHERE appointment.id = $1
               AND appointment.branch_id = $2
             LIMIT 1`,
            [appointmentId, req.branchAccess.activeBranch.id]
          );
          if (!fallback.rows.length) {
            return res.status(404).json({ message: "Appointment not found." });
          }
          const reminders = clinicSms?.listReminders
            ? await clinicSms.listReminders(appointmentId).catch(() => [])
            : [];
          const smsLogs = clinicSms?.listSmsLogs
            ? await clinicSms.listSmsLogs({ appointmentId, limit: 20 }).catch(() => [])
            : [];
          return res.json({
            appointment: {
              ...mapAppointment(fallback.rows[0]),
              smsReminders: reminders,
              smsLogs,
            },
          });
        } catch (fallbackError) {
          console.error("Staff appointment detail fallback error:", fallbackError.message);
        }
      }
      console.error("Staff appointment detail error:", error.message);
      return res.status(500).json({ message: "Unable to load appointment details." });
    }
  });

  router.patch("/appointments/:id", async (req, res) => {
    const appointmentId = numericId(req.params.id);
    const action = stringValue(req.body?.action, 40)?.toLowerCase();

    if (!appointmentId || !APPOINTMENT_ACTIONS.has(action)) {
      return res.status(400).json({ message: "Choose a valid appointment action." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const currentResult = await client.query(
        `SELECT *
         FROM patient_portal_appointments
         WHERE id = $1
           AND branch_id = $2
         FOR UPDATE`,
        [appointmentId, req.branchAccess.activeBranch.id]
      );
      const current = currentResult.rows[0];
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Appointment not found." });
      }

      let nextStatus = current.status;
      let nextDate = current.appointment_date;
      let nextTime = current.appointment_time;
      let patientTitle = "Appointment updated";
      let patientBody = "";

      if (action === "approve" || action === "confirm") {
        nextStatus = "confirmed";
        patientTitle = "Appointment confirmed";
        patientBody = `Your ${current.service_name} appointment is confirmed for ${schedulePart(current.appointment_date, 10)}${schedulePart(current.appointment_time, 5) ? ` at ${schedulePart(current.appointment_time, 5)}` : ""}.`;
      } else if (action === "deny" || action === "cancel") {
        nextStatus = "cancelled";
        patientTitle = action === "deny" ? "Appointment request declined" : "Appointment cancelled";
        patientBody =
          action === "deny"
            ? "Your appointment request could not be approved. Please choose another available time."
            : "Your appointment has been cancelled. Contact the clinic if you need assistance.";
      } else {
        const requestedDate = stringValue(req.body?.appointmentDate, 10);
        const requestedTime = stringValue(req.body?.appointmentTime, 5);
        if (!isTodayOrLater(requestedDate) || !isTime(requestedTime)) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(400).json({
            message: "Choose a valid appointment date and time for the reschedule.",
          });
        }

        const conflict = await client.query(
          `SELECT id
           FROM patient_portal_appointments
           WHERE dentist_id = $1
             AND appointment_date = $2
             AND appointment_time = $3
             AND id <> $4
             AND status NOT IN ('cancelled', 'no_show')
           LIMIT 1`,
          [current.dentist_id, requestedDate, requestedTime, appointmentId]
        );
        if (conflict.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(409).json({
            message: "That dentist already has an active appointment at the selected time.",
          });
        }

        nextStatus = "confirmed";
        nextDate = requestedDate;
        nextTime = requestedTime;
        patientTitle = "Appointment rescheduled";
        patientBody = `Your ${current.service_name} appointment is now scheduled for ${schedulePart(requestedDate, 10)} at ${schedulePart(requestedTime, 5)}.`;
      }

      const result = await client.query(
        `UPDATE patient_portal_appointments
         SET status = $1,
             appointment_date = $2,
             appointment_time = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4
         RETURNING *`,
        [nextStatus, nextDate, nextTime, appointmentId]
      );
      const saved = result.rows[0];
      if (appointmentNoticeChanged(current, saved)) {
        await notifyPatient(client, {
          userId: current.user_id,
          type: "appointment",
          title: patientTitle,
          body: patientBody,
          entityType: "appointment",
          entityId: appointmentId,
        });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      if (clinicSms?.notifyAppointmentSms) {
        clinicSms
          .notifyAppointmentSms({
            userId: current.user_id,
            appointment: result.rows[0],
            action,
            actorRole: "staff",
            actorId: req.staff?.id,
          })
          .catch((smsError) => console.warn("Appointment SMS failed:", smsError.message));
      }

      const patientResult = await db.query(
        `SELECT CONCAT_WS(' ', first_name, last_name) AS patient_name, phone AS patient_phone
         FROM users
         WHERE id::text = $1
         LIMIT 1`,
        [String(current.user_id)]
      );
      return res.json({
        appointment: mapAppointment({
          ...result.rows[0],
          patient_name: patientResult.rows[0]?.patient_name,
          patient_phone: patientResult.rows[0]?.patient_phone,
        }),
        smsQueued: Boolean(clinicSms?.notifyAppointmentSms),
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That dentist already has an active appointment at the selected time.",
        });
      }
      console.error("Staff appointment update error:", error.message);
      return res.status(500).json({ message: "Unable to update the appointment." });
    } finally {
      client.release();
    }
  });

  router.get("/hmo-submissions", async (req, res) => {
    const branchId = req.branchAccess?.activeBranch?.id;
    const status = stringValue(req.query.status, 40)?.toLowerCase() || "pending_verification";
    if (!branchId) {
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        submissions: [],
      });
    }
    try {
      const submissions = await hmoVerification.listSubmissions(db, { branchId, status });
      return res.json({
        ...branchAccess.publicContext(req.branchAccess),
        submissions,
      });
    } catch (error) {
      if (isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "HMO verification is not available. Run npm run migrate:hmo-verification.",
        });
      }
      console.error("Staff HMO submissions error:", error.message);
      return res.status(500).json({ message: "Unable to load HMO submissions." });
    }
  });

  router.patch("/hmo-submissions/:id", async (req, res) => {
    const submissionId = numericId(req.params.id);
    const status = stringValue(req.body?.status, 40)?.toLowerCase();
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!submissionId || !branchId || !HMO_VERIFICATION_STATUSES.has(status) || status === "pending_verification" || status === "not_applicable") {
      return res.status(400).json({
        message: "Provide a valid HMO verification status: verified or rejected.",
      });
    }
    try {
      const result = await hmoVerification.verifySubmission(db, {
        id: submissionId,
        branchId,
        staffId: req.staff?.id,
        status,
        clinicSms,
      });
      if (result.submission?.userId) {
        await notifyPatient(db, {
          userId: result.submission.userId,
          type: "hmo",
          title: status === "verified" ? "HMO coverage verified" : "HMO coverage needs attention",
          body:
            status === "verified"
              ? "Clinic staff verified your HMO coverage. Open your Patient Dashboard to view the status."
              : "Clinic staff could not verify your HMO coverage. Please contact the front desk.",
          entityType: "hmo_submission",
          entityId: result.submission.id,
        }).catch(() => {});
      }
      return res.json({
        submission: result.submission,
        sms: result.sms,
        alreadyRecorded: Boolean(result.alreadyRecorded),
      });
    } catch (error) {
      if (error?.status) return res.status(error.status).json({ message: error.message });
      if (isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "HMO verification is not available. Run npm run migrate:hmo-verification.",
        });
      }
      console.error("Staff HMO verification error:", error.message);
      return res.status(500).json({ message: "Unable to update HMO verification." });
    }
  });

  router.patch("/appointments/:id/hmo-verification", async (req, res) => {
    const appointmentId = numericId(req.params.id);
    const status = stringValue(req.body?.status, 40)?.toLowerCase();
    const branchId = req.branchAccess?.activeBranch?.id;

    if (!appointmentId || !branchId || !HMO_VERIFICATION_STATUSES.has(status) || status === "pending_verification" || status === "not_applicable") {
      return res.status(400).json({
        message: "Provide a valid HMO verification status: verified or rejected.",
      });
    }

    try {
      const result = await hmoVerification.verifyByAppointment(db, {
        appointmentId,
        branchId,
        staffId: req.staff?.id,
        status,
        clinicSms,
      });
      if (result.submission?.userId) {
        await notifyPatient(db, {
          userId: result.submission.userId,
          type: "hmo",
          title: status === "verified" ? "HMO coverage verified" : "HMO coverage needs attention",
          body:
            status === "verified"
              ? "Clinic staff verified your HMO coverage. Open your Patient Dashboard to view the status."
              : "Clinic staff could not verify your HMO coverage. Please contact the front desk.",
          entityType: "hmo_submission",
          entityId: result.submission.id,
        }).catch(() => {});
      }
      const appointmentResult = await db.query(
        `SELECT
           appointment.*,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
           patient.phone AS patient_phone,
           patient.email AS patient_email
         FROM patient_portal_appointments AS appointment
         JOIN users AS patient ON patient.id::text = appointment.user_id
         WHERE appointment.id = $1
           AND appointment.branch_id = $2
         LIMIT 1`,
        [appointmentId, branchId]
      );
      return res.json({
        appointment: mapAppointment(appointmentResult.rows[0]),
        submission: result.submission,
        sms: result.sms,
        alreadyRecorded: Boolean(result.alreadyRecorded),
      });
    } catch (error) {
      if (error?.status) return res.status(error.status).json({ message: error.message });
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "HMO verification is not available. Run npm run migrate:hmo-verification.",
        });
      }
      console.error("Staff HMO verification error:", error.message);
      return res.status(500).json({ message: "Unable to update HMO verification." });
    }
  });

  router.get("/dentist-availability", async (req, res) => {
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    try {
      const result = await db.query(
        `SELECT availability.id, availability.dentist_id, availability.dentist_name,
                availability.availability_date, availability.start_time, availability.end_time, availability.status
         FROM staff_portal_dentist_availability AS availability
         WHERE availability.availability_date >= CURRENT_DATE
           AND EXISTS (
             SELECT 1
             FROM clinic_branch_assignments AS assignment
             JOIN users AS dentist ON dentist.id::text = assignment.user_id::text
             LEFT JOIN admin_portal_dentist_profiles AS profile
               ON profile.user_id = dentist.id::text
             WHERE assignment.branch_id = $1
               AND LOWER(dentist.role) = 'dentist'
               AND (
                 dentist.id::text = availability.dentist_id
                 OR profile.catalog_dentist_id = availability.dentist_id
               )
           )
         ORDER BY availability.availability_date ASC, availability.start_time ASC, availability.dentist_name ASC
         LIMIT 200`,
        [branchId]
      );
      return res.json({
        availability: result.rows.map((entry) => ({
          id: entry.id,
          dentistId: entry.dentist_id,
          dentistName: entry.dentist_name,
          date: entry.availability_date,
          startTime: entry.start_time,
          endTime: entry.end_time,
          status: entry.status,
        })),
      });
    } catch (error) {
      console.error("Dentist availability error:", error.message);
      return res.status(500).json({ message: "Unable to load dentist availability." });
    }
  });

  function requireStaffActiveBranch(req) {
    if (req.branchAccess?.paused || req.branchAccess?.activeBranch?.active === false) {
      const error = new Error(
        req.branchAccess?.message || "This branch is inactive. Patient records are not available."
      );
      error.status = 403;
      throw error;
    }
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      const error = new Error(
        req.branchAccess?.message || "No branch is assigned to this account."
      );
      error.status = 403;
      throw error;
    }
    return branchId;
  }

  async function requireStaffEligibleRecord(req, recordId) {
    const branchId = requireStaffActiveBranch(req);
    const detail = await clinicalPatients.getClinicalRecord(db, recordId);
    if (!detail || detail.record.archived) {
      const error = new Error("Patient record not found.");
      error.status = 404;
      throw error;
    }
    // Staff Patient Records is a clinic-wide directory (same as Dentist).
    // A qualifying appointment is not required to list or open a record.
    const relationship = { allowed: true, branchIds: branchId ? [String(branchId)] : [] };
    return { detail, relationship, branchId };
  }

  router.get("/patients", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    let branchId;
    try {
      branchId = requireStaffActiveBranch(req);
    } catch (error) {
      return res.status(error.status || 403).json({ message: error.message });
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
      return res.json({
        total,
        patients: patients.map((record) => {
          const nextAppointment = clinicalPatients.resolveClinicalNextAppointment(record, []);
          return {
            id: record.id,
            recordCode: record.recordCode,
            patientId: record.patientId || record.recordCode || null,
            patientCategory: record.patientCategory || null,
            firstName: record.firstName,
            lastName: record.lastName,
            fullName: record.fullName,
            patientName: record.fullName,
            email: record.email,
            phone: record.phone,
            dateOfBirth: record.dateOfBirth,
            gender: record.gender,
            age: record.age,
            ageSex: record.ageSex || clinicalPatients.formatAgeSex(record.age, record.gender),
            lastVisit: record.lastTreatmentDate,
            lastTreatment: record.lastTreatment,
            lastTreatmentDate: record.lastTreatmentDate,
            amountPaid: record.lastAmountPaid,
            nextAppointmentDate: nextAppointment?.date || record.nextAppointmentDate || null,
            nextAppointmentTime: nextAppointment?.time || record.nextAppointmentTime || null,
            accountStatus: record.linkedUserId ? "linked_account" : "clinical_record",
            linkedUserId: record.linkedUserId || null,
            profileLocked: Boolean(record.profileLocked || record.linkedUserId),
            accountLinked: Boolean(record.accountLinked || record.linkedUserId),
            isVerified: record.staffVerificationStatus === "verified",
            staffVerificationStatus: record.staffVerificationStatus || "pending",
            isClinicalRecord: true,
          };
        }),
      });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Staff patient search error:", error.message);
      return res.status(500).json({ message: "Unable to load patient records." });
    }
  });

  router.post("/patients", async (req, res) => {
    try {
      const record = await clinicalPatients.createClinicalRecord(
        db,
        {
          firstName: req.body?.firstName,
          lastName: req.body?.lastName,
          email: req.body?.email,
          phone: req.body?.phone,
          dateOfBirth: req.body?.dateOfBirth,
          gender: req.body?.gender,
          address: req.body?.address,
          notes: [req.body?.emergencyContact, req.body?.medicalDentalNotes]
            .filter(Boolean)
            .join(" | "),
        },
        { id: req.staff.id, role: "staff" }
      );

      try {
        await notifyStaff({
          type: "patient",
          title: "Patient clinical record registered",
          body: `${record.fullName} was added to the clinical patient registry (not a login account).`,
          entityType: "clinical_patient",
          entityId: record.id,
          branchId: req.branchAccess?.activeBranch?.id || null,
        });
      } catch (notifyError) {
        console.warn("Staff registration notification was not created:", notifyError.message);
      }

      return res.status(201).json({
        message: "Patient clinical record created (not a login account).",
        patient: {
          ...record,
          patientName: record.fullName,
          accountStatus: "clinical_record",
          isClinicalRecord: true,
        },
        invitationSent: false,
      });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Staff patient registration error:", error.message);
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to register the patient record.",
      });
    }
  });

  router.patch("/patients/:id", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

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
      "nextAppointmentDate",
      "nextAppointmentTime",
    ]) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
        allowed[key] = req.body[key];
      }
    }
    if (!Object.keys(allowed).length) {
      return res.status(400).json({
        message: "Provide a supported patient-record field to update.",
      });
    }

    try {
      await requireStaffEligibleRecord(req, recordId);
      const record = await clinicalPatients.updateClinicalRecord(db, recordId, allowed, {
        id: req.staff.id,
        role: "staff",
      });
      const [enriched] = await clinicalPatients.enrichRecordsFromLinkedProfiles(db, [record]);
      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff",
        actorRole: "staff",
        action: "Next Appointment Updated",
        targetType: "clinical_patient",
        targetId: String(recordId),
        targetLabel: enriched.patientId || enriched.fullName,
        result: "success",
        detail: `Next appointment set to ${enriched.nextAppointmentDate || "—"} ${enriched.nextAppointmentTime || ""}`.trim(),
        ipAddress: req.ip || null,
      }).catch(() => {});
      return res.json({
        message: "Appointment information updated on the shared patient dental record.",
        patient: {
          ...enriched,
          patientName: enriched.fullName,
          ageSex: enriched.ageSex || clinicalPatients.formatAgeSex(enriched.age, enriched.gender),
          isClinicalRecord: true,
        },
      });
    } catch (error) {
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to update the patient record.",
      });
    }
  });

  router.patch("/patients/:id/verification", async (_req, res) => {
    return res.status(403).json({
      message:
        "Patient account verification is Admin-only. Staff cannot verify, approve, or reject patient accounts.",
    });
  });

  attachClinicalDocumentRoutes(router, {
    db,
    uploadDirectory: path.join(process.cwd(), "uploads", "patient-portal"),
    notifyStaff,
    openRecord: async (req, recordId) => {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const name = `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff";
      return {
        ...opened,
        actor: { id: req.staff.id, name, role: "staff" },
      };
    },
    // Clinic-wide directory (eee2f52): staff see every document and X-ray
    // for the patient, from any branch. Dentist keeps its own access filter.
    filterDocuments: (rows) => rows || [],
  });
  attachStaffClinicalMutations(router, {
    db,
    requireStaffEligibleRecord,
    scheduleApproachingQueueSms,
    notifyStaff,
  });

  router.patch("/patients/:id/treatments/:treatmentId", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const treatmentId = Number.parseInt(req.params.treatmentId, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !Number.isSafeInteger(treatmentId) || treatmentId <= 0) {
      return res.status(400).json({ message: "A valid patient record and treatment id are required." });
    }

    const forbiddenClinical = Object.keys(req.body || {}).filter((key) => key !== "amountPaid");
    if (forbiddenClinical.length) {
      return res.status(403).json({
        message:
          "Staff can only update Amount Paid on treatments. Clinical fields are dentist-owned.",
        rejectedFields: forbiddenClinical,
      });
    }

    if (!Object.prototype.hasOwnProperty.call(req.body || {}, "amountPaid")) {
      return res.status(400).json({ message: "amountPaid is required." });
    }

    try {
      const staffBranchId = req.branchAccess?.activeBranch?.id;
      if (!staffBranchId) {
        return res.status(403).json({ message: "No branch is assigned to this account." });
      }
      await requireStaffEligibleRecord(req, recordId);
      let currentTreatment;
      try {
        const existing = await db.query(
          `SELECT amount_paid, originating_branch_id
           FROM clinic_patient_treatments
           WHERE id = $1 AND clinical_record_id = $2
           LIMIT 1`,
          [treatmentId, recordId]
        );
        currentTreatment = existing.rows[0];
        if (currentTreatment && !recordAccess.staffCanViewTreatment(currentTreatment, staffBranchId)) {
          return res.status(403).json({ message: "That treatment is not available at this branch." });
        }
      } catch (lookupError) {
        if (lookupError?.code !== "42703") throw lookupError;
        const existing = await db.query(
          `SELECT amount_paid
           FROM clinic_patient_treatments
           WHERE id = $1 AND clinical_record_id = $2
           LIMIT 1`,
          [treatmentId, recordId]
        );
        currentTreatment = existing.rows[0];
      }
      if (!currentTreatment) {
        return res.status(404).json({ message: "Treatment not found." });
      }
      const before = currentTreatment.amount_paid != null ? Number(currentTreatment.amount_paid || 0) : null;
      const treatment = await clinicalPatients.updateTreatmentAmountPaid(
        db,
        recordId,
        treatmentId,
        req.body.amountPaid,
        { id: req.staff.id, role: "staff" }
      );
      const payment = patientData.paymentSummary(treatment.amountCharged, treatment.amountPaid);

      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff",
        actorRole: "staff",
        action: "Amount Paid Updated",
        targetType: "clinical_treatment",
        targetId: String(treatment.id),
        targetLabel: treatment.treatment,
        result: "success",
        detail: `Patient record ${recordId}. Previous: ${before ?? "—"}. New: ${payment.amountPaid}. Status: ${payment.paymentStatus}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});

      return res.json({
        message: "Amount paid updated on the shared patient dental record.",
        treatment: {
          id: treatment.id,
          treatment: treatment.treatment,
          treatmentDate: treatment.treatmentDate,
          ...payment,
          status: treatment.status,
        },
      });
    } catch (error) {
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to update the amount paid.",
      });
    }
  });

  router.delete("/patients/:id", async (_req, res) => {
    return res.status(403).json({
      message: "Staff cannot archive patient records. Clinical records stay available for appointment and payment updates.",
    });
  });

  router.get("/patients/:id", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const detail = opened.detail;
      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff",
        actorRole: "staff",
        action: "Staff viewed patient record",
        targetType: "clinical_patient",
        targetId: String(recordId),
        targetLabel: detail.record.recordCode || detail.record.patientId || String(recordId),
        result: "success",
        detail: `Viewed branch-scoped record at branch ${opened.branchId}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});

      let appointments = [];
      try {
        appointments = await clinicalPatients.listLinkedAppointments(db, detail.record, { limit: 100 });
        const staffBranchId = req.branchAccess?.activeBranch?.id;
        if (staffBranchId && detail.record.linkedUserId) {
          const scoped = await db.query(
            `SELECT id FROM patient_portal_appointments WHERE user_id = $1 AND branch_id = $2`,
            [String(detail.record.linkedUserId), staffBranchId]
          );
          const ids = new Set(scoped.rows.map((row) => String(row.id)));
          appointments = appointments.filter((appointment) => ids.has(String(appointment.id)));
        }
      } catch (appointmentError) {
        if (appointmentError.code !== "42703" && appointmentError.code !== "42P01") {
          console.warn("Staff clinical appointments lookup failed:", appointmentError.message);
        }
      }

      const nextAppointment = clinicalPatients.resolveClinicalNextAppointment(
        detail.record,
        appointments
      );
      const staffBranchId = opened.branchId;
      const treatments = detail.treatments
        .filter((record) => recordAccess.staffCanViewTreatment(record, staffBranchId))
        .map((record) => {
          const payment = patientData.paymentSummary(record.amountCharged, record.amountPaid);
          const visible = recordAccess.presentTreatment(record, {
            encounterBranchIds: staffBranchId ? [String(staffBranchId)] : [],
            grants: [],
          });
          return {
            id: record.id,
            treatment: record.treatment,
            name: record.treatment,
            dentist: record.dentistName,
            date: record.treatmentDate,
            treatmentDate: record.treatmentDate,
            status: record.status,
            notes: "",
            diagnosis: visible.diagnosis,
            diagnosisNotes: visible.diagnosisNotes,
            originatingBranchId: visible.originatingBranchId,
            attributionReview: visible.attributionReview,
            toothNumber: record.toothNumber,
            durationMinutes: record.durationMinutes,
            appointmentId: record.appointmentId || null,
            queueEntryId: record.queueEntryId || null,
            visitSequence: record.visitSequence || null,
            ...payment,
          };
        });
      const currentVisit = await clinicalPatients.listCurrentVisitForRecord(db, detail.record, {
        branchId: staffBranchId,
      });
      const needsReviewVisits = await clinicalPatients.listNeedsReviewVisitsForRecord(db, detail.record, {
        branchId: staffBranchId,
      });

      return res.json({
        treatments,
        appointments,
        nextAppointment,
        restrictedHistory: false,
        hasRestrictedCrossBranchHistory: false,
        currentVisit,
        needsReviewVisits,
        patient: {
          ...detail.record,
          patientName: detail.record.fullName,
          ageSex:
            detail.record.ageSex ||
            clinicalPatients.formatAgeSex(detail.record.age, detail.record.gender),
          accountStatus: detail.record.linkedUserId ? "linked_account" : "clinical_record",
          isClinicalRecord: true,
          patientId: detail.record.patientId || detail.record.recordCode || null,
          patientCategory: detail.record.patientCategory || null,
          profileLocked: Boolean(detail.record.profileLocked || detail.record.linkedUserId),
          accountLinked: Boolean(detail.record.accountLinked || detail.record.linkedUserId),
          linkedUserId: detail.record.linkedUserId || null,
          isVerified: detail.record.staffVerificationStatus === "verified",
          staffVerificationStatus: detail.record.staffVerificationStatus || "pending",
          staffVerifiedAt: detail.record.staffVerifiedAt || null,
          createdAt: detail.record.createdAt,
          nextAppointmentDate: detail.record.nextAppointmentDate || nextAppointment?.date || null,
          nextAppointmentTime: detail.record.nextAppointmentTime || nextAppointment?.time || null,
          nextAppointment,
          profile: {
            date_of_birth: detail.record.dateOfBirth,
            gender: detail.record.gender,
            address: detail.record.address,
            emergency_contact_name: detail.record.emergencyContactName,
            emergency_contact_relationship: detail.record.emergencyContactRelationship,
            emergency_contact_phone: detail.record.emergencyContactPhone,
            allergies: detail.record.allergies,
            existing_conditions: detail.record.existingConditions,
            current_medications: detail.record.currentMedications,
            dental_concerns: detail.record.dentalConcerns,
          },
          appointments,
          treatments,
          currentVisit,
        },
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message, code: error.code });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Staff patient detail error:", error.message);
      return res.status(500).json({ message: "Unable to load the patient record." });
    }
  });

  async function staffRecordDocuments(req, res, { documentType = null, responseKey = "documents" } = {}) {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      const params = [];
      let ownerSql;
      if (linkedUserId) {
        params.push(String(linkedUserId));
        ownerSql = "user_id = $1";
      } else {
        // Walk-in / clinic-only record: load documents attached to this clinical record.
        params.push(recordId);
        ownerSql = "record_id = $1";
      }
      let typeSql = "";
      if (documentType) {
        params.push(documentType);
        typeSql = ` AND document_type = $${params.length}`;
      }
      const documentsResult = await db
        .query(
          `SELECT id, original_name, mime_type, byte_size, created_at, document_type, originating_branch_id
           FROM patient_portal_documents
           WHERE ${ownerSql}${typeSql}
           ORDER BY created_at DESC`,
          params
        )
        .catch((error) => {
          if (error.code !== "42703" && error.code !== "42P01") throw error;
          return db.query(
            `SELECT id, original_name, mime_type, byte_size, created_at, document_type
             FROM patient_portal_documents
             WHERE ${ownerSql}${typeSql}
             ORDER BY created_at DESC`,
            params
          );
        });
      const rows = documentsResult.rows || [];
      return res.json({
        [responseKey]: rows.map((document) => ({
          id: document.id,
          name: document.original_name,
          mimeType: document.mime_type,
          size: document.byte_size,
          uploadedAt: document.created_at,
          documentType: document.document_type || null,
        })),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error("Staff patient documents error:", error.message);
      return res.status(500).json({ message: "Unable to load documents." });
    }
  }

  router.get("/patients/:id/treatments", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const staffBranchId = opened.branchId;
      return res.json({
        treatments: opened.detail.treatments
          .filter((record) => recordAccess.staffCanViewTreatment(record, staffBranchId))
          .map((record) => {
            const payment = patientData.paymentSummary(record.amountCharged, record.amountPaid);
            const visible = recordAccess.presentTreatment(record, {
              encounterBranchIds: staffBranchId ? [String(staffBranchId)] : [],
              grants: [],
            });
            return {
              id: record.id,
              treatment: record.treatment,
              name: record.treatment,
              dentist: record.dentistName,
              date: record.treatmentDate,
              treatmentDate: record.treatmentDate,
              status: record.status,
              notes: "",
              diagnosis: visible.diagnosis,
              diagnosisNotes: visible.diagnosisNotes,
              originatingBranchId: visible.originatingBranchId,
              ...payment,
            };
          }),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      return res.status(500).json({ message: "Unable to load treatments." });
    }
  });

  router.get("/patients/:id/payments", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const branchId = opened.branchId;
      const linkedUserId = opened.detail.record.linkedUserId;
      let invoices = [];
      if (linkedUserId) {
        try {
          await ensureInvoiceBranchColumn(db);
          const result = await db.query(
            `SELECT invoice.*
             FROM staff_portal_invoices AS invoice
             WHERE ${invoiceAtBranchSql("invoice", 1)}
               AND invoice.patient_user_id = $2
             ORDER BY invoice.invoice_date DESC, invoice.id DESC
             LIMIT 100`,
            [branchId, String(linkedUserId)]
          );
          invoices = result.rows.map(mapInvoice);
        } catch (billingError) {
          if (!isMissingRelation(billingError)) throw billingError;
          invoices = [];
        }
      }
      const treatments = (opened.detail.treatments || [])
        .filter((record) => recordAccess.staffCanViewTreatment(record, branchId))
        .map((record) => {
          const payment = patientData.paymentSummary(record.amountCharged, record.amountPaid);
          return {
            id: `treatment-${record.id}`,
            source: "treatment",
            serviceName: record.treatment,
            amount: payment.amountCharged,
            amountPaid: payment.amountPaid,
            paymentStatus: payment.paymentStatus,
            invoiceDate: record.treatmentDate,
          };
        });
      const payments = invoices.length
        ? invoices.map((invoice) => ({ ...invoice, source: "invoice" }))
        : treatments;
      return res.json({ payments, invoices });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error("Staff patient payments error:", error.message);
      return res.status(500).json({ message: "Unable to load payment information." });
    }
  });

  router.get("/patients/:id/xrays", (req, res) =>
    staffRecordDocuments(req, res, { documentType: "xray", responseKey: "xrays" })
  );
  router.get("/patients/:id/medical-documents", (req, res) =>
    staffRecordDocuments(req, res, { documentType: medicalDocuments.DOCUMENT_TYPE, responseKey: "documents" })
  );
  router.get("/patients/:id/documents", (req, res) => staffRecordDocuments(req, res, { responseKey: "documents" }));
  router.get("/patients/:id/attachments", (req, res) =>
    staffRecordDocuments(req, res, { responseKey: "attachments" })
  );

  router.get("/patients/:id/dental-chart", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }

    const dentalChartSync = require("../services/dentalChartSync");
    try {
      await requireStaffEligibleRecord(req, recordId);
      const record = await db.query(
        `SELECT id FROM clinic_patient_records
         WHERE id = $1 AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1`,
        [recordId]
      );
      if (!record.rows.length) {
        return res.status(404).json({ message: "Patient record not found." });
      }

      try {
        await dentalChartSync.rebuildChartFromTreatments(
          db,
          recordId,
          {
            id: req.staff.id,
            role: "staff",
          },
          {
            originatingBranchIds: req.branchAccess?.activeBranch?.id
              ? [String(req.branchAccess.activeBranch.id)]
              : [],
          }
        );
      } catch (rebuildError) {
        console.warn("Staff dental chart rebuild skipped:", rebuildError.message);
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
        readOnly: false,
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
      if (error.status) {
        return res.status(error.status).json({ message: error.message, code: error.code });
      }
      if (clinicalPatients.isMissingRelation(error) || error?.code === "42P01") {
        return res.status(503).json({
          message: "Dental chart is not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Staff dental chart load error:", error.message);
      return res.status(500).json({ message: "Unable to load the dental chart." });
    }
  });

  router.get("/notifications", async (req, res) => {
    const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
    const scopeSql = req.branchAccess?.legacy
      ? ""
      : visibleNotificationSql("staff_portal_notifications", branchId, branchId ? 2 : 0);
    const scopeParams = branchId ? [String(req.staff.id), branchId] : [String(req.staff.id)];
    function mapNotification(notification) {
      const entityType = notification.entity_type || null;
      const entityId = notification.entity_id || null;
      const type = notification.type;
      let targetPage = null;
      const normalizedType = String(type || "").toLowerCase();
      const normalizedEntity = String(entityType || "").toLowerCase();
      if (normalizedType === "check_in" || normalizedEntity === "queue") {
        targetPage = "queue";
      } else if (
        normalizedType.startsWith("appointment") ||
        normalizedEntity === "appointment" ||
        normalizedType === "document" ||
        normalizedEntity === "document"
      ) {
        targetPage = "appointments";
      } else if (
        normalizedType === "billing" ||
        normalizedType === "payment" ||
        normalizedEntity === "billing" ||
        normalizedEntity === "invoice"
      ) {
        targetPage = "billing";
      } else if (
        normalizedEntity === "clinical_patient" ||
        normalizedEntity === "patient" ||
        normalizedType === "patient"
      ) {
        targetPage = "patient-records";
      } else if (normalizedType === "prescription" || normalizedEntity === "prescription") {
        targetPage = "prescriptions";
      }

      return {
        id: notification.id,
        type,
        title: notification.title,
        body: notification.body,
        entityType,
        entityId,
        targetPage,
        targetId: entityId,
        actionStatus: notification.action_status || "pending",
        read: Boolean(notification.read_at),
        createdAt: notification.created_at,
      };
    }

    try {
      const result = await db.query(
        `SELECT id, type, title, body, entity_type, entity_id, action_status, read_at, created_at
         FROM staff_portal_notifications
         WHERE user_id = $1
         ${scopeSql}
         ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
         LIMIT 200`,
        scopeParams
      );
      const unread = await db.query(
        `SELECT COUNT(*)::int AS count
         FROM staff_portal_notifications
         WHERE user_id = $1 AND read_at IS NULL
         ${scopeSql}`,
        scopeParams
      );
      return res.json({
        notifications: result.rows.map(mapNotification),
        unreadCount: Number(unread.rows[0]?.count || 0),
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        try {
          const fallback = await db.query(
            `SELECT id, type, title, body, entity_type, entity_id, read_at, created_at
             FROM staff_portal_notifications
             WHERE user_id = $1
             ${scopeSql}
             ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
             LIMIT 200`,
            scopeParams
          );
          const unread = await db.query(
            `SELECT COUNT(*)::int AS count
             FROM staff_portal_notifications
             WHERE user_id = $1 AND read_at IS NULL
             ${scopeSql}`,
            scopeParams
          );
          return res.json({
            notifications: fallback.rows.map((notification) =>
              mapNotification({ ...notification, action_status: "pending" })
            ),
            unreadCount: Number(unread.rows[0]?.count || 0),
          });
        } catch (fallbackError) {
          console.error("Staff notifications fallback error:", fallbackError.message);
        }
      }
      console.error("Staff notifications error:", error.message);
      return res.status(500).json({ message: "Unable to load notifications." });
    }
  });

  router.patch("/notifications/read-all", async (req, res) => {
    try {
      const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
      const scopeSql = req.branchAccess?.legacy
        ? ""
        : visibleNotificationSql("staff_portal_notifications", branchId, branchId ? 2 : 0);
      const scopeParams = branchId ? [String(req.staff.id), branchId] : [String(req.staff.id)];
      const result = await db.query(
        `UPDATE staff_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND read_at IS NULL
         ${scopeSql}`,
        scopeParams
      );
      return res.json({ markedRead: result.rowCount || 0 });
    } catch (error) {
      console.error("Staff mark all notifications read error:", error.message);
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
        : visibleNotificationSql("staff_portal_notifications", branchId, branchId ? 3 : 0);
      const scopeParams = branchId
        ? [notificationId, String(req.staff.id), branchId]
        : [notificationId, String(req.staff.id)];
      const result = await db.query(
        `UPDATE staff_portal_notifications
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
      console.error("Staff notification update error:", error.message);
      return res.status(500).json({ message: "Unable to update the notification." });
    }
  });

  router.patch("/notifications/:id/action", async (req, res) => {
    const notificationId = numericId(req.params.id);
    const actionStatus = stringValue(req.body?.actionStatus, 40)?.toLowerCase();

    if (!notificationId || !NOTIFICATION_ACTION_STATUSES.has(actionStatus)) {
      return res.status(400).json({
        message: "Provide a valid actionStatus: pending, in_progress, or completed.",
      });
    }

    try {
      const branchId = req.branchAccess?.legacy ? null : req.branchAccess?.activeBranch?.id || null;
      const scopeSql = req.branchAccess?.legacy
        ? ""
        : visibleNotificationSql("staff_portal_notifications", branchId, branchId ? 4 : 0);
      const scopeParams = branchId
        ? [actionStatus, notificationId, String(req.staff.id), branchId]
        : [actionStatus, notificationId, String(req.staff.id)];
      const result = await db.query(
        `UPDATE staff_portal_notifications
         SET action_status = $1,
             read_at = CASE
               WHEN $1 = 'completed' THEN COALESCE(read_at, CURRENT_TIMESTAMP)
               ELSE read_at
             END
         WHERE id = $2
           AND user_id = $3
         ${scopeSql}
         RETURNING id, type, title, body, entity_type, entity_id, action_status, read_at, created_at`,
        scopeParams
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Notification not found." });
      }

      const notification = result.rows[0];
      return res.json({
        notification: {
          id: notification.id,
          type: notification.type,
          title: notification.title,
          body: notification.body,
          entityType: notification.entity_type,
          entityId: notification.entity_id,
          actionStatus: notification.action_status || actionStatus,
          read: Boolean(notification.read_at),
          createdAt: notification.created_at,
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "Notification action status is not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Staff notification action error:", error.message);
      return res.status(500).json({ message: "Unable to update notification action status." });
    }
  });

  router.get("/profile", (req, res) => {
    const staff = req.staff;
    return res.json({
      profile: {
        id: staff.id,
        staffId: staff.id,
        firstName: staff.first_name || "",
        lastName: staff.last_name || "",
        fullName: `${staff.first_name || ""} ${staff.last_name || ""}`.trim(),
        email: staff.email || "",
        phone: staff.phone || "",
        role: "Staff / Secretary",
        position: "Front Desk Coordinator",
        clinicBranch: "Amethyst Dental Clinic",
        accountStatus: (staff.status || "active").toLowerCase(),
      },
    });
  });

  router.put("/profile", async (req, res) => {
    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);

    if (!firstName || !lastName || !email || !phone) {
      return res.status(400).json({ message: "Name, email address, and phone number are required." });
    }

    try {
      const result = await db.query(
        `UPDATE users
         SET first_name = $1, last_name = $2, email = $3, phone = $4
         WHERE id = $5
           AND LOWER(role) = 'staff'
         RETURNING id, first_name, last_name, email, phone, status`,
        [firstName, lastName, email, phone, String(req.staff.id)]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Staff profile not found." });
      }
      const staff = result.rows[0];
      return res.json({
        profile: {
          id: staff.id,
          firstName: staff.first_name,
          lastName: staff.last_name,
          fullName: `${staff.first_name} ${staff.last_name}`.trim(),
          email: staff.email,
          phone: staff.phone,
          role: "Staff / Secretary",
          position: "Front Desk Coordinator",
          clinicBranch: "Amethyst Dental Clinic",
          accountStatus: (staff.status || "active").toLowerCase(),
        },
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({ message: "That email address or phone number is already in use." });
      }
      console.error("Staff profile update error:", error.message);
      return res.status(500).json({ message: "Unable to save the staff profile." });
    }
  });

  router.post("/profile/password", async (req, res) => {
    const currentPassword = stringValue(req.body?.currentPassword, 200);
    const newPassword = stringValue(req.body?.newPassword, 200);
    if (!currentPassword || !newPassword || newPassword.length < 8) {
      return res.status(400).json({ message: "Provide your current password and a new password (8+ characters)." });
    }
    try {
      const result = await db.query(
        `SELECT id, password_hash FROM users WHERE id = $1 AND LOWER(role) = 'staff' LIMIT 1`,
        [String(req.staff.id)]
      );
      const staff = result.rows[0];
      if (!staff?.password_hash) {
        return res.status(404).json({ message: "Staff profile not found." });
      }
      const matches = await bcrypt.compare(currentPassword, staff.password_hash);
      if (!matches) {
        return res.status(401).json({ message: "Current password is incorrect." });
      }
      const passwordHash = await bcrypt.hash(newPassword, 10);
      await updatePasswordHash(db, {
        userId: req.staff.id,
        passwordHash,
        whereSql: "AND LOWER(role) = 'staff'",
      });
      return res.json({ message: "Password updated successfully." });
    } catch (error) {
      console.error("Staff password update error:", error.message);
      return res.status(500).json({ message: "Unable to update the password." });
    }
  });

  router.post("/check-in", async (req, res) => {
    const method = stringValue(req.body?.method, 40)?.toLowerCase() || "manual";
    const payload = staffCheckIn.parseQrPayload(req.body?.code || req.body?.qrPayload || req.body?.rfidTag);
    const appointmentId =
      staffCheckIn.numericId(req.body?.appointmentId) || payload?.appointmentId || null;
    const patientId =
      staffCheckIn.stringValue(req.body?.patientId, 120) || payload?.patientId || null;
    const rfidTag =
      staffCheckIn.normalizeRfidTag(req.body?.rfidTag) ||
      (method === "rfid"
        ? staffCheckIn.normalizeRfidTag(payload?.rfidTag || payload?.code)
        : staffCheckIn.normalizeRfidTag(payload?.rfidTag));
    const phone = method === "rfid" ? null : staffCheckIn.stringValue(req.body?.phone, 40);
    const email = method === "rfid" ? null : staffCheckIn.stringValue(req.body?.email, 254);

    if (method === "rfid" && !rfidTag && !appointmentId) {
      return res.status(400).json({
        message: "Tap a patient RFID card on the reader to check in.",
      });
    }

    const scannedRaw = String(req.body?.rfidTag || req.body?.code || req.body?.qrPayload || rfidTag || "");
    if (method === "rfid" && /walkin=|walk-in-check-in|https?:\/\//i.test(scannedRaw)) {
      return res.status(400).json({
        message:
          "This is the patient QR code, not an RFID card. Ask the patient to scan it with their phone (or use Scan QR in the patient app). RFID check-in uses the physical card assigned in Admin → RFID.",
      });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_portal_queue'))");

      let appointment = null;
      let walkInCreated = false;
      if (appointmentId) {
        appointment = await staffCheckIn.findAppointmentForCheckIn(client, { appointmentId });
      }

      if (!appointment) {
        let patient = null;
        try {
          if (method !== "rfid") {
            patient = await staffCheckIn.findPatient(client, {
              patientId,
              rfidTag,
              code: payload?.code,
              phone,
              email,
            });
          }
        } catch (lookupError) {
          if (!isMissingRelation(lookupError)) throw lookupError;
          // Missing optional columns/relations leave the txn aborted unless we roll back first.
          await client.query("ROLLBACK");
          transactionOpen = false;
          await client.query("BEGIN");
          transactionOpen = true;
          await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_portal_queue'))");
          if (method !== "rfid") {
            patient = await staffCheckIn.findPatient(client, { patientId, code: payload?.code, phone, email });
          }
        }
        if (method === "rfid") {
          const holder = await staffCheckIn.findRfidCardHolder(client, rfidTag);
          const eligible =
            holder &&
            String(holder.role || "").toLowerCase() === "patient" &&
            !rfidScanErrors.isInactivePatientStatus(holder)
              ? holder
              : null;
          if (!eligible) {
            await client.query("ROLLBACK");
            transactionOpen = false;
            if (holder && String(holder.role || "").toLowerCase() === "patient") {
              staffRfidEvents.recordRfidEvent({
                rfidTag,
                branchId: req.branchAccess?.activeBranch?.id || null,
                status: "failed",
                message: rfidScanErrors.RFID_INACTIVE_MESSAGE,
                errorCode: rfidScanErrors.RFID_ERROR_CODES.INACTIVE,
                patient: rfidScanErrors.patientSummary(holder),
              });
              return res.status(403).json({
                message: rfidScanErrors.RFID_INACTIVE_MESSAGE,
                errorCode: rfidScanErrors.RFID_ERROR_CODES.INACTIVE,
                patient: rfidScanErrors.patientSummary(holder),
              });
            }
            staffRfidEvents.recordRfidEvent({
              rfidTag,
              branchId: req.branchAccess?.activeBranch?.id || null,
              status: "failed",
              message: rfidScanErrors.RFID_UNASSIGNED_MESSAGE,
              errorCode: rfidScanErrors.RFID_ERROR_CODES.UNASSIGNED,
            });
            return res.status(404).json({
              message: rfidScanErrors.RFID_UNASSIGNED_MESSAGE,
              errorCode: rfidScanErrors.RFID_ERROR_CODES.UNASSIGNED,
            });
          }
          patient = eligible;
        }

        if (!patient) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          if (method === "rfid") {
            staffRfidEvents.recordRfidEvent({
              rfidTag,
              branchId: req.branchAccess?.activeBranch?.id || null,
              status: "failed",
              message: rfidScanErrors.RFID_UNASSIGNED_MESSAGE,
              errorCode: rfidScanErrors.RFID_ERROR_CODES.UNASSIGNED,
            });
          }
          return res.status(404).json({
            message:
              method === "rfid"
                ? rfidScanErrors.RFID_UNASSIGNED_MESSAGE
                : "Patient not found for this check-in code.",
            errorCode: method === "rfid" ? rfidScanErrors.RFID_ERROR_CODES.UNASSIGNED : undefined,
          });
        }
        if (!patient.is_verified) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          if (method === "rfid") {
            staffRfidEvents.recordRfidEvent({
              rfidTag,
              branchId: req.branchAccess?.activeBranch?.id || null,
              status: "failed",
              message: "Patient account is not verified yet.",
              patient: {
                id: patient.id,
                fullName: `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
              },
            });
          }
          return res.status(403).json({
            message: "Patient account is not verified yet.",
            patient: {
              id: patient.id,
              fullName: `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
            },
          });
        }
        const allowWalkIn = method === "rfid";
        const resolved = await staffCheckIn.resolveAppointmentForCheckIn(client, patient, {
          allowWalkIn,
          branchId: req.branchAccess?.activeBranch?.id || null,
        });
        appointment = resolved.appointment;
        walkInCreated = Boolean(resolved.walkInCreated);
        if (!appointment) {
          let diagnosis = null;
          try {
            diagnosis = await staffCheckIn.diagnoseMissingCheckInAppointment(client, patient);
          } catch (diagnoseError) {
            console.warn("Check-in diagnosis failed:", diagnoseError.message);
          }
          await client.query("ROLLBACK");
          transactionOpen = false;
          const message = diagnosis?.hint
            ? `No eligible appointment found for this patient today. ${diagnosis.hint}`
            : "No eligible appointment found for this patient today.";
          if (method === "rfid") {
            staffRfidEvents.recordRfidEvent({
              rfidTag,
              branchId: req.branchAccess?.activeBranch?.id || null,
              status: "failed",
              message,
              patient: {
                id: patient.id,
                fullName: `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
                phone: patient.phone,
              },
            });
          }
          return res.status(404).json({
            message,
            patient: {
              id: patient.id,
              fullName: `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
              phone: patient.phone,
            },
            diagnosis,
          });
        }
      }

      const checkIn = await staffCheckIn.performStaffCheckIn(client, {
        appointment,
        staff: req.staff,
        notifyClinicStaff: notifyStaff,
        notifyClinicDentists: notifyDentist,
        checkInMethod: method,
        branchId: req.branchAccess?.activeBranch?.id || null,
        patientId: String(scannedRaw || "").trim().startsWith("{") ? payload?.patientId || null : null,
      });

      await client.query("COMMIT");
      transactionOpen = false;
      safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || appointment.branch_id || null,
      }).catch((estimateError) => {
        console.warn("Staff check-in wait estimate skipped:", estimateError.message);
      });

      if (walkInCreated && clinicSms?.handleAppointmentEvent) {
        clinicSms
          .handleAppointmentEvent({
            appointment,
            action: "created",
            actorRole: "staff",
            actorId: req.staff?.id,
          })
          .catch((smsError) => console.warn("Walk-in appointment SMS failed:", smsError.message));
      }

      if (!checkIn.alreadyCheckedIn && clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId: appointment.user_id,
            queueEntry: checkIn.queueEntry,
            actorRole: "staff",
            actorId: req.staff?.id,
          })
          .catch((smsError) => console.warn("Staff check-in SMS failed:", smsError.message));
      }

      const successPayload = {
        message: checkIn.alreadyCheckedIn
          ? "Patient already checked in."
          : walkInCreated
            ? "Walk-in patient checked in successfully."
            : "Patient checked in successfully.",
        method,
        walkInCreated: Boolean(walkInCreated),
        verified: true,
        patient: {
          id: appointment.user_id,
          fullName: appointment.patient_name || "Patient",
          phone: appointment.patient_phone || null,
          email: appointment.patient_email || null,
        },
        appointment: {
          id: appointment.id,
          service: appointment.service_name,
          dentist: appointment.dentist_name,
          date: appointment.appointment_date,
          time: appointment.appointment_time,
          status: "checked_in",
        },
        queue: {
          id: checkIn.queueEntry.id,
          token: checkIn.queueEntry.token,
          queueNumber: checkIn.queueEntry.token,
          position: checkIn.queueEntry.position,
          status: displayQueueStatus(checkIn.queueEntry.status),
          waitMinutes: Number(checkIn.queueEntry.estimated_wait_minutes || 0),
          checkedInAt: checkIn.queueEntry.checked_in_at || new Date().toISOString(),
        },
      };

      if (method === "rfid") {
        staffRfidEvents.recordRfidEvent({
          rfidTag,
          branchId: req.branchAccess?.activeBranch?.id || appointment.branch_id || null,
          status: "success",
          message: successPayload.message,
          patient: successPayload.patient,
          appointment: successPayload.appointment,
          queue: successPayload.queue,
          walkInCreated: successPayload.walkInCreated,
        });
      }

      return res.status(checkIn.alreadyCheckedIn ? 200 : 201).json(successPayload);
    } catch (error) {
      if (transactionOpen) {
        await safeRollback(client);
      }
      const failure = checkInFailureResponse(error);
      if (!error.status || error.status >= 500) {
        logCheckInFailure("Staff check-in", error);
      }
      const errorCode = method === "rfid" ? rfidScanErrors.classifyCheckInError(error) || failure.errorCode : failure.errorCode;
      if (method === "rfid") {
        staffRfidEvents.recordRfidEvent({
          rfidTag,
          branchId: req.branchAccess?.activeBranch?.id || null,
          status: "failed",
          message: failure.message,
          errorCode,
        });
      }
      return res.status(failure.status).json({
        message: failure.message,
        errorCode: errorCode || undefined,
        code: failure.code,
      });
    } finally {
      client.release();
    }
  });

  router.get("/rfid-events", async (req, res) => {
    const sinceId = Number.parseInt(String(req.query.sinceId || "0"), 10) || 0;
    const branchId = req.branchAccess?.activeBranch?.id || null;
    return res.json({
      latest: staffRfidEvents.latestRfidEvent(branchId),
      events: staffRfidEvents.listRfidEvents({ sinceId, limit: 20, branchId }),
    });
  });

  function requestFrontendOrigin(req) {
    return req.get("origin") || req.get("referer") || "";
  }

  router.get("/check-in/qr-session", async (req, res) => {
    try {
      const session = await staffWalkInQr.getActiveWalkInQrSession(db, {
        staffId: req.staff.id,
        frontendOrigin: requestFrontendOrigin(req),
      });
      return res.json({ session });
    } catch (error) {
      if (staffWalkInQr.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Walk-in QR check-in is not available. Run npm run migrate:walkin-qr.",
        });
      }
      console.error("Staff QR session load error:", error.message);
      return res.status(500).json({ message: "Unable to load the walk-in QR session." });
    }
  });

  router.post("/check-in/qr-session", async (req, res) => {
    try {
      // Revoke any active sessions for this desk staff so only one QR is shown.
      await db.query(
        `UPDATE staff_walkin_qr_sessions
         SET revoked_at = CURRENT_TIMESTAMP
         WHERE created_by_user_id = $1
           AND revoked_at IS NULL
           AND expires_at > CURRENT_TIMESTAMP`,
        [String(req.staff.id)]
      );
      const branchId = req.branchAccess?.activeBranch?.id || null;
      if (branchId) {
        const settings = await branchCheckIn.loadBranchCheckIn(db, branchId);
        if (!settings.legacy && settings.row && !settings.row.qr_enabled) {
          return res.status(409).json({ message: "QR check-in is turned off for this clinic branch." });
        }
      }
      const session = await staffWalkInQr.createWalkInQrSession(db, {
        staffId: req.staff.id,
        frontendOrigin: requestFrontendOrigin(req),
        branchId,
      });
      return res.status(201).json({
        message: "Walk-in QR code generated. Ask the patient to scan it with their phone.",
        session,
      });
    } catch (error) {
      if (staffWalkInQr.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Walk-in QR check-in is not available. Run npm run migrate:walkin-qr.",
        });
      }
      console.error("Staff QR session create error:", error.message);
      return res.status(500).json({ message: "Unable to generate the walk-in QR code." });
    }
  });

  router.post("/check-in/qr-session/:id/revoke", async (req, res) => {
    const sessionId = numericId(req.params.id);
    if (!sessionId) {
      return res.status(400).json({ message: "A valid QR session is required." });
    }
    try {
      const revoked = await staffWalkInQr.revokeWalkInQrSession(db, {
        sessionId,
        staffId: req.staff.id,
      });
      if (!revoked) {
        return res.status(404).json({ message: "Active QR session not found." });
      }
      return res.json({ message: "Walk-in QR code revoked." });
    } catch (error) {
      if (staffWalkInQr.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Walk-in QR check-in is not available. Run npm run migrate:walkin-qr.",
        });
      }
      console.error("Staff QR session revoke error:", error.message);
      return res.status(500).json({ message: "Unable to revoke the walk-in QR code." });
    }
  });

  router.get("/queue/summary", async (req, res) => {
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.json({
        currentlyWaiting: 0,
        inTreatment: 0,
        completed: 0,
        averageWaitingTime: 0,
      });
    }
    try {
      const [waiting, inTreatment, completed, avgWait] = await Promise.all([
        db.query(
          `SELECT COUNT(*) AS count FROM patient_portal_queue_entries AS queue
           WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
             AND queue.status IN ('checked_in', 'waiting', 'preparing', 'called')
             AND branch_id = $1`,
          [branchId]
        ),
        db.query(
          `SELECT COUNT(*) AS count FROM patient_portal_queue_entries AS queue
           WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
             AND ${dashboardOps.queueStatusSql("queue", "in_treatment")}
             AND branch_id = $1`,
          [branchId]
        ),
        db.query(
          `SELECT COUNT(*) AS count FROM patient_portal_queue_entries AS queue
           WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
             AND ${dashboardOps.queueStatusSql("queue", "completed")}
             AND branch_id = $1`,
          [branchId]
        ),
        db.query(
          `SELECT COALESCE(AVG(estimated_wait_minutes), 0) AS avg
           FROM patient_portal_queue_entries AS queue
           WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
             AND status IN ('checked_in', 'waiting', 'preparing', 'called')
             AND branch_id = $1`,
          [branchId]
        ),
      ]);
      return res.json({
        currentlyWaiting: count(waiting.rows[0], "count"),
        inTreatment: count(inTreatment.rows[0], "count"),
        completed: count(completed.rows[0], "count"),
        averageWaitingTime: Math.round(Number(avgWait.rows[0]?.avg || 0)),
      });
    } catch (error) {
      console.error("Staff queue summary error:", error.message);
      return res.status(500).json({ message: "Unable to load queue summary." });
    }
  });

  router.post("/queue/recalculate-estimates", async (_req, res) => {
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
      console.error("Staff wait estimate recalculation error:", error.message);
      return res.status(500).json({ message: "Unable to recalculate queue estimates." });
    }
  });

  router.post("/queue/reset", async (req, res) => {
    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const result = await client.query(
        `UPDATE patient_portal_queue_entries
         SET status = 'completed', updated_at = CURRENT_TIMESTAMP
         WHERE DATE(checked_in_at) = CURRENT_DATE
           AND status NOT IN ('completed', 'cancelled', 'no_show', 'not_served', 'needs_review')
           AND branch_id = $1
         RETURNING id`,
        [req.branchAccess.activeBranch.id]
      );
      await safeRecalculateQueueWaitEstimates(client, {
        fromPosition: 1,
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      await client.query("COMMIT");
      transactionOpen = false;
      return res.json({
        message: "Live queue cleared for end-of-day operations.",
        cleared: result.rowCount || 0,
      });
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK");
      console.error("Staff queue reset error:", error.message);
      return res.status(500).json({ message: "Unable to reset the queue." });
    } finally {
      client.release();
    }
  });

  router.get("/billing", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    try {
      await ensureInvoiceBranchColumn(db);
      const params = [branchId];
      let whereSql = invoiceAtBranchSql("invoice", 1);
      if (search) {
        params.push(`%${search}%`);
        whereSql += ` AND (invoice.invoice_code ILIKE $2 OR invoice.patient_name ILIKE $2 OR invoice.service_name ILIKE $2 OR COALESCE(invoice.patient_phone, '') ILIKE $2)`;
      }
      const result = await db.query(
        `SELECT invoice.*
         FROM staff_portal_invoices AS invoice
         WHERE ${whereSql}
         ORDER BY invoice.invoice_date DESC, invoice.id DESC
         LIMIT 200`,
        params
      );
      return res.json({ invoices: result.rows.map(mapInvoice) });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.json({
          invoices: [],
          setupRequired: true,
          message: "Billing tables are missing. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Staff billing list error:", error.message);
      return res.status(500).json({ message: "Unable to load invoices." });
    }
  });

  router.post("/billing", async (req, res) => {
    const patientName = stringValue(req.body?.patientName, 160);
    const serviceName = stringValue(req.body?.serviceName, 160);
    const amount = Number(req.body?.amount);
    const amountPaid = Number(req.body?.amountPaid ?? 0);
    const patientUserId = stringValue(req.body?.patientUserId, 120);
    const patientPhone = stringValue(req.body?.patientPhone, 40);
    const appointmentId = numericId(req.body?.appointmentId);
    const notes = stringValue(req.body?.notes, 2000);
    let paymentStatus = stringValue(req.body?.paymentStatus, 40)?.toLowerCase() || "pending";

    if (!patientName || !serviceName || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ message: "Patient name, service, and a valid amount are required." });
    }
    if (!Number.isFinite(amountPaid) || amountPaid < 0) {
      return res.status(400).json({ message: "amountPaid must be zero or greater." });
    }
    if (!PAYMENT_STATUSES.has(paymentStatus)) {
      paymentStatus = patientData.paymentStatus(amount, amountPaid);
    }

    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }

    try {
      if (appointmentId) {
        await assertOperationalAtStaffBranch(db, { appointmentId, branchId });
      }
      await ensureInvoiceBranchColumn(db);
      const staffName = `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff";
      const result = await db.query(
        `INSERT INTO staff_portal_invoices (
           invoice_code, patient_user_id, patient_name, patient_phone, appointment_id,
           service_name, amount, amount_paid, payment_status, notes, created_by, created_by_name, branch_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          invoiceCode(),
          patientUserId,
          patientName,
          patientPhone,
          appointmentId,
          serviceName,
          amount,
          amountPaid,
          paymentStatus,
          notes,
          String(req.staff.id),
          staffName,
          branchId,
        ]
      );
      return res.status(201).json({
        message: "Invoice generated successfully.",
        invoice: mapInvoice(result.rows[0]),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "Billing tables are missing. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Staff billing create error:", error.message);
      return res.status(500).json({ message: "Unable to create the invoice." });
    }
  });

  router.patch("/billing/:id", async (req, res) => {
    const invoiceId = numericId(req.params.id);
    if (!invoiceId) {
      return res.status(400).json({ message: "A valid invoice ID is required." });
    }
    const hasAmount = req.body?.amount !== undefined && req.body?.amount !== null && req.body?.amount !== "";
    const hasPaid = req.body?.amountPaid !== undefined && req.body?.amountPaid !== null && req.body?.amountPaid !== "";
    const amount = hasAmount ? Number(req.body.amount) : null;
    const amountPaid = hasPaid ? Number(req.body.amountPaid) : null;
    const paymentStatus = stringValue(req.body?.paymentStatus, 40)?.toLowerCase();
    const notes = stringValue(req.body?.notes, 2000);
    const serviceName = req.body?.serviceName === undefined ? null : stringValue(req.body.serviceName, 160);
    const invoiceDate = req.body?.invoiceDate === undefined ? null : stringValue(req.body.invoiceDate, 10);

    if (hasAmount && (!Number.isFinite(amount) || amount < 0)) {
      return res.status(400).json({ message: "Amount must be zero or greater." });
    }
    if (hasPaid && (!Number.isFinite(amountPaid) || amountPaid < 0)) {
      return res.status(400).json({ message: "Paid amount must be zero or greater." });
    }
    if (paymentStatus && !PAYMENT_STATUSES.has(paymentStatus)) {
      return res.status(400).json({ message: "Invalid payment status." });
    }
    if (serviceName !== null && !serviceName) {
      return res.status(400).json({ message: "Service name is required." });
    }
    if (invoiceDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
      return res.status(400).json({ message: "Date must be YYYY-MM-DD." });
    }

    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }

    try {
      await ensureInvoiceBranchColumn(db);
      const current = await db.query(
        `SELECT invoice.*
         FROM staff_portal_invoices AS invoice
         WHERE invoice.id = $1
           AND ${invoiceAtBranchSql("invoice", 2)}
         LIMIT 1`,
        [invoiceId, branchId]
      );
      if (!current.rows.length) {
        return res.status(404).json({ message: "Invoice not found." });
      }
      const row = current.rows[0];
      const nextAmount = amount === null ? Number(row.amount) : amount;
      const nextPaid = amountPaid === null ? Number(row.amount_paid) : amountPaid;
      if (nextPaid > nextAmount) {
        return res.status(400).json({ message: "Paid amount cannot be greater than the service amount." });
      }
      const nextService = serviceName === null ? row.service_name : serviceName;
      const nextDate = invoiceDate === null ? row.invoice_date : invoiceDate;
      let nextStatus = paymentStatus || row.payment_status;
      if (!paymentStatus) {
        nextStatus = patientData.paymentStatus(nextAmount, nextPaid);
      }
      const result = await db.query(
        `UPDATE staff_portal_invoices
         SET service_name = $1,
             amount = $2,
             amount_paid = $3,
             payment_status = $4,
             invoice_date = $5,
             notes = COALESCE($6, notes),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $7
         RETURNING *`,
        [nextService, nextAmount, nextPaid, nextStatus, nextDate, notes, invoiceId]
      );
      const updated = mapInvoice(result.rows[0]);
      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff",
        actorRole: "staff",
        action: "Invoice Updated",
        targetType: "staff_invoice",
        targetId: String(updated.id),
        targetLabel: updated.invoiceCode || updated.serviceName,
        result: "success",
        detail: `Service ${row.service_name} → ${updated.serviceName}. Amount ${row.amount} → ${updated.amount}. Paid ${row.amount_paid} → ${updated.amountPaid}. Status ${row.payment_status} → ${updated.paymentStatus}. Date ${row.invoice_date} → ${updated.invoiceDate}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});
      return res.json({
        message: "Invoice updated successfully.",
        invoice: updated,
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "Billing tables are missing. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Staff billing update error:", error.message);
      return res.status(500).json({ message: "Unable to update the invoice." });
    }
  });

  router.get("/billing/:id", async (req, res) => {
    const invoiceId = numericId(req.params.id);
    if (!invoiceId) {
      return res.status(400).json({ message: "A valid invoice ID is required." });
    }
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    try {
      await ensureInvoiceBranchColumn(db);
      const result = await db.query(
        `SELECT invoice.*
         FROM staff_portal_invoices AS invoice
         WHERE invoice.id = $1
           AND ${invoiceAtBranchSql("invoice", 2)}
         LIMIT 1`,
        [invoiceId, branchId]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Invoice not found." });
      }
      return res.json({ invoice: mapInvoice(result.rows[0]) });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "Billing tables are missing. Run npm run migrate:staff-operations.",
        });
      }
      return res.status(500).json({ message: "Unable to load the invoice." });
    }
  });

  router.get("/sms-logs", async (req, res) => {
    const smsHelper = clinicSms || req.app?.locals?.clinicSms || null;
    if (!smsHelper?.listSmsLogs) {
      return res.json({ logs: [] });
    }
    try {
      const logs = await smsHelper.listSmsLogs({
        limit: Number(req.query.limit) || 50,
        appointmentId: numericId(req.query.appointmentId),
        patientUserId: stringValue(req.query.patientUserId, 120),
        branchId: req.branchAccess?.activeBranch?.id || null,
      });
      return res.json({ logs });
    } catch (error) {
      console.error("Staff SMS logs error:", error.message);
      return res.status(500).json({ message: "Unable to load SMS history." });
    }
  });

  router.post("/notifications/sms/preview", async (req, res) => {
    const patientPhone = stringValue(req.body?.phone, 40);
    const messageType = stringValue(req.body?.messageType, 60) || "manual";
    const customMessage = stringValue(req.body?.message, 480);
    const appointmentId = numericId(req.body?.appointmentId);
    const queueEntryId = numericId(req.body?.queueEntryId);
    const smsHelper = clinicSms || req.app?.locals?.clinicSms || null;
    if (!smsHelper?.isValidPhMobile?.(patientPhone) && !smsHelper?.formatPhoneSemaphore?.(patientPhone)) {
      return res.status(400).json({ message: "Enter a valid Philippine mobile number." });
    }
    if (!smsHelper?.isValidPhMobile(patientPhone)) {
      return res.status(400).json({ message: "Enter a valid Philippine mobile number." });
    }

    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    try {
      await assertOperationalAtStaffBranch(db, { appointmentId, queueEntryId, branchId });
    } catch (error) {
      return res.status(error.status || 403).json({ message: error.message });
    }

    let appointment = null;
    let queueEntry = null;
    if (appointmentId) {
      const result = await db.query(
        `SELECT * FROM patient_portal_appointments WHERE id = $1 AND branch_id = $2 LIMIT 1`,
        [appointmentId, branchId]
      );
      appointment = result.rows[0] || null;
    }
    if (queueEntryId) {
      const result = await db.query(
        `SELECT * FROM patient_portal_queue_entries WHERE id = $1 AND branch_id = $2 LIMIT 1`,
        [queueEntryId, branchId]
      );
      queueEntry = result.rows[0] || null;
    }
    const settings = smsHelper.getSmsSettings ? await smsHelper.getSmsSettings() : {};
    const message =
      smsHelper.previewMessage?.({
        messageType,
        appointment,
        queueEntry,
        customMessage,
        clinicName: settings.clinicName,
      }) || customMessage;
    if (!message) {
      return res.status(400).json({ message: "A message is required to preview." });
    }
    return res.json({
      recipientMasked: smsHelper.maskPhone(patientPhone),
      phone: smsHelper.formatPhoneSemaphore(patientPhone),
      message,
      messageType,
      appointmentId,
      queueEntryId,
    });
  });

  router.post("/notifications/sms", async (req, res) => {
    const patientPhone = stringValue(req.body?.phone, 40);
    const messageBody = stringValue(req.body?.message, 480);
    const messageType = stringValue(req.body?.messageType, 60) || "manual";
    const patientUserId = stringValue(req.body?.patientUserId, 120);
    const appointmentId = numericId(req.body?.appointmentId);
    const queueEntryId = numericId(req.body?.queueEntryId);
    const confirmed = req.body?.confirm === true || req.body?.confirmed === true;

    if (!patientPhone || !messageBody) {
      return res.status(400).json({ message: "Phone number and message are required." });
    }
    if (!confirmed) {
      return res.status(400).json({ message: "Confirm Send SMS before the message is submitted." });
    }

    const smsHelper = clinicSms || req.app?.locals?.clinicSms || null;
    if (!smsHelper?.isValidPhMobile?.(patientPhone)) {
      return res.status(400).json({ message: "Enter a valid Philippine mobile number." });
    }

    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    try {
      await assertOperationalAtStaffBranch(db, { appointmentId, queueEntryId, branchId });
    } catch (error) {
      return res.status(error.status || 403).json({ message: error.message });
    }

    let deliveryStatus = "failed";
    let errorDetail = null;
    let clinicLogId = null;
    let providerMessageId = null;
    let recipientMasked = smsHelper?.maskPhone?.(patientPhone) || null;

    if (!smsHelper?.sendClinicSms) {
      errorDetail = "Clinic SMS service is unavailable.";
    } else {
      const category = String(messageType || "").startsWith("queue")
        ? "queue"
        : String(messageType || "").startsWith("appointment")
          ? "appointment"
          : "general";
      const result = await smsHelper.sendClinicSms({
        userId: patientUserId,
        phone: patientPhone,
        message: messageBody,
        messageType,
        appointmentId,
        queueEntryId,
        category,
        respectPreferences: true,
        actorRole: "staff",
        actorId: req.staff.id,
        origin: "manual",
      });
      deliveryStatus =
        result.status === "delivered"
          ? "delivered"
          : result.status === "sent"
            ? "sent"
            : result.status === "skipped"
              ? "skipped"
              : "failed";
      errorDetail = result.reason || null;
      clinicLogId = result.logId || null;
      providerMessageId = result.providerMessageId || null;
      recipientMasked = result.recipientMasked || recipientMasked;
    }

    try {
      const staffLogStatus =
        deliveryStatus === "sent" || deliveryStatus === "delivered"
          ? "sent"
          : deliveryStatus === "skipped"
            ? "pending"
            : "failed";
      const result = await db.query(
        `INSERT INTO staff_portal_sms_logs (
           staff_user_id, patient_user_id, patient_phone, appointment_id,
           message_type, message_body, delivery_status, error_detail
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING *`,
        [
          String(req.staff.id),
          patientUserId,
          patientPhone,
          appointmentId,
          messageType,
          messageBody,
          staffLogStatus,
          errorDetail,
        ]
      );
      const failedMessage = errorDetail
        ? `SMS could not be sent. ${errorDetail}`
        : "SMS could not be sent. Delivery was logged as failed.";
      const httpStatus =
        deliveryStatus === "failed" ? 502 : deliveryStatus === "sent" || deliveryStatus === "delivered" ? 201 : 202;
      return res.status(httpStatus).json({
        message:
          deliveryStatus === "delivered"
            ? "Notification delivered."
            : deliveryStatus === "sent"
              ? "Notification accepted by the SMS provider."
              : deliveryStatus === "skipped"
                ? errorDetail || "SMS was skipped by clinic or patient settings."
                : failedMessage,
        sms: {
          id: result.rows[0].id,
          clinicLogId,
          status: deliveryStatus,
          recipientMasked,
          providerMessageId,
          createdAt: result.rows[0].created_at,
          errorDetail: result.rows[0].error_detail,
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        const httpStatus =
          deliveryStatus === "failed" ? 502 : deliveryStatus === "sent" || deliveryStatus === "delivered" ? 201 : 202;
        return res.status(httpStatus).json({
          message:
            deliveryStatus === "sent" || deliveryStatus === "delivered"
              ? "Notification accepted by the SMS provider."
              : errorDetail || "SMS could not be fully logged.",
          sms: { status: deliveryStatus, recipientMasked, errorDetail, clinicLogId, providerMessageId },
        });
      }
      console.error("Staff SMS log error:", error.message);
      return res.status(500).json({ message: "Unable to log the SMS notification." });
    }
  });

  router.get("/export/:report", async (req, res) => {
    const report = stringValue(req.params.report, 30)?.toLowerCase();
    const branchId = req.branchAccess?.activeBranch?.id;
    if (!branchId) {
      return res.status(403).json({ message: "No branch is assigned to this account." });
    }
    let headers;
    let rows;
    let fileName;

    try {
      if (report === "check-ins" || report === "queue") {
        const result = await db.query(
          `SELECT
             queue.token,
             queue.position,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             appointment.dentist_name,
             queue.status,
             queue.estimated_wait_minutes,
             queue.checked_in_at
           FROM patient_portal_queue_entries AS queue
           JOIN users AS patient ON patient.id::text = queue.user_id
           LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
           WHERE DATE(queue.checked_in_at) = CURRENT_DATE
             AND (
               queue.branch_id = $1
               OR (queue.branch_id IS NULL AND appointment.branch_id = $1)
             )
           ORDER BY queue.position ASC`,
          [branchId]
        );
        headers = ["Queue #", "Patient", "Dentist", "Status", "Wait Minutes", "Checked In"];
        rows = result.rows.map((row) => [
          row.token || `#${row.position}`,
          row.patient_name,
          row.dentist_name,
          displayQueueStatus(row.status),
          row.estimated_wait_minutes,
          row.checked_in_at,
        ]);
        fileName = `${report}-log.csv`;
      } else if (report === "appointments") {
        const result = await db.query(
          `SELECT
             appointment.appointment_date,
             appointment.appointment_time,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             appointment.service_name,
             appointment.dentist_name,
             appointment.status
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           WHERE appointment.branch_id = $1
           ORDER BY appointment.appointment_date DESC, appointment.appointment_time DESC
           LIMIT 1000`,
          [branchId]
        );
        headers = ["Date", "Time", "Patient", "Treatment", "Dentist", "Status"];
        rows = result.rows.map((row) => [
          row.appointment_date,
          row.appointment_time,
          row.patient_name,
          row.service_name,
          row.dentist_name,
          row.status,
        ]);
        fileName = "appointments-log.csv";
      } else {
        return res.status(404).json({ message: "That export report is not available." });
      }

      const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      return res.send(`\uFEFF${csv}`);
    } catch (error) {
      console.error("Staff export error:", error.message);
      return res.status(500).json({ message: "Unable to export this report." });
    }
  });

  return router;
}

module.exports = {
  createStaffPortalRouter,
  displayQueueStatus,
  requireStaffAccount,
  appointmentNoticeChanged,
};
