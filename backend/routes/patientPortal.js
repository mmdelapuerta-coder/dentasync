"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const patientData = require("../services/patientData");
const express = require("express");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const { rememberFromFile, resolveStoredDocument } = require("../services/clinicUploadBlobs");
const { accessTokenPayload, updatePasswordHash } = require("../services/sessionRevocation");
const { linkClinicalRecordsToUser, listTreatmentsForVisit } = require("../services/clinicalPatients");
const {
  publicWaitEstimate,
  waitEstimateFromRow,
  loadPatientQueueBoard,
  safeRecalculateQueueWaitEstimates,
} = require("../services/queueWaitPrediction");
const {
  answerWithOptionalGemini,
  loadClinicKnowledge,
  loadAuthorizedPatientContext,
  detectLanguage,
  consumeAssistantRateLimit,
  looksLikeImageFollowUp,
  normalizeQuestion,
  APPROVED_HMO_PROVIDERS,
} = require("../services/clinicAssistant");
const {
  loadAiSettings,
  isChatbotEnabled,
  isAiFeatureEnabled,
  chatbotUnavailableMessage,
} = require("../services/aiSettings");
const {
  analyzeDentalImageBuffer,
  readOwnedPatientImage,
  DISCLAIMER: IMAGE_ANALYSIS_DISCLAIMER,
} = require("../services/dentalImageAnalysis");
const staffCheckIn = require("../services/staffCheckIn");
const { insertPatientNotification, mapPatientNotification } = require("../services/patientPortalNotifications");
const dentalWellness = require("../services/dentalWellness");
const staffWalkInQr = require("../services/staffWalkInQr");
const { withSavepoint, safeRollback, schemaError, checkInFailureResponse, logCheckInFailure } = require("../services/postgresTxn");
const staffRfidEvents = require("../services/staffRfidEvents");
const clinicSchedule = require("../services/clinicSchedule");
const patientBranchBooking = require("../services/patientBranchBooking");
const accountDependents = require("../services/accountDependents");
const patientAiConversations = require("../services/patientAiConversations");
const { resolveAppSecrets } = require("../lib/securityConfig");
const { attachDentalAuthorizationRoutes } = require("./dentalAuthorization");
const prescriptions = require("../services/prescriptions");
const { loadApprovedClinicCatalog, resolveCatalog } = require("../services/approvedClinicCatalog");
const medicalDocuments = require("../services/medicalDocuments");
const documentUploadConsent = require("../services/documentUploadConsent");
const appointmentLifecycle = require("../services/appointmentLifecycle");
const bookingLimits = require("../services/bookingLimits");
const { writeAdminAudit } = require("../services/adminAudit");
const { recordQueueStatusEvent } = require("../services/queueStatusHistory");
const dashboardOps = require("../services/dashboardOps");
const hmoVerification = require("../services/hmoVerification");
const appointmentBookingServices = require("../services/appointmentBookingServices");

const SERVICES = [
  {
    id: "cleaning",
    name: "Dental Cleaning / Oral Prophylaxis",
    description:
      "Professional dental cleaning helps remove plaque and hardened deposits from the teeth. The recommended cleaning approach depends on your oral health and the dentist's assessment.",
    durationMinutes: 45,
    estimatedCost: 1500,
  },
  {
    id: "extraction",
    name: "Tooth Extraction",
    description: "Tooth extraction care.",
    durationMinutes: 60,
    estimatedCost: 3500,
  },
  {
    id: "filling",
    name: "Permanent Filling / Restoration",
    description: "Permanent filling and restoration.",
    durationMinutes: 45,
    estimatedCost: 2500,
  },
  {
    id: "root-canal",
    name: "Root Canal Treatment",
    description: "Root canal treatment is priced per canal after the dentist assesses the tooth.",
    durationMinutes: 90,
    estimatedCost: 5000,
  },
  {
    id: "orthodontic-consultation",
    name: "Orthodontics / Braces",
    description:
      "Orthodontic treatment helps improve the alignment of teeth and the bite. Standard metal braces and invisible braces are discussed with a dentist based on your dental needs and treatment goals.",
    durationMinutes: 30,
    estimatedCost: 5000,
  },
  {
    id: "whitening",
    name: "Teeth Whitening",
    description: "Professional teeth whitening.",
    durationMinutes: 60,
    estimatedCost: 8000,
  },
  {
    id: "general-consultation",
    name: "Oral Examination / Consultation",
    description: "Oral examination and consultation.",
    durationMinutes: 30,
    estimatedCost: 800,
  },
  {
    id: "emergency-care",
    name: "Emergency Dental Care",
    description: "Emergency dental care.",
    durationMinutes: 45,
    estimatedCost: 2000,
    bookable: false,
  },
  {
    id: "oral-surgery",
    name: "Oral Surgery",
    description: "Oral surgery procedures.",
    durationMinutes: 90,
    estimatedCost: 15000,
    bookable: false,
  },
  {
    id: "odontectomy",
    name: "Odontectomy",
    description: "Surgical removal of an impacted or wisdom tooth.",
    durationMinutes: 90,
    estimatedCost: 5000,
  },
  {
    id: "frenectomy",
    name: "Frenectomy",
    description: "Frenectomy procedure.",
    durationMinutes: 45,
    estimatedCost: 5000,
  },
  {
    id: "ortho-adjustment",
    name: "Ortho Adjustment",
    description:
      "An orthodontic adjustment visit. This is a separate procedure from braces payment plans and from retainer products.",
    durationMinutes: 30,
    estimatedCost: 0,
  },
  {
    id: "dentures",
    name: "Dentures",
    description:
      "Dentures are removable dental appliances designed to replace missing teeth and help restore everyday oral function and appearance. The suitable denture type and materials depend on the patient's needs and the dentist's assessment.",
    durationMinutes: 60,
    estimatedCost: 7500,
  },
  {
    id: "fixed-bridge",
    name: "Fixed Bridge / Dental Crowns",
    description:
      "A fixed bridge replaces one or more missing teeth by joining replacement teeth to neighboring teeth. A crown restores or covers an individual tooth. Material and unit count are confirmed after an exam.",
    durationMinutes: 60,
    estimatedCost: 7000,
  },
  {
    id: "dental-crowns",
    name: "Dental Crowns",
    description: "A dental crown to restore a tooth. Porcelain-fused-to-metal and zirconia options are confirmed after an exam.",
    durationMinutes: 60,
    estimatedCost: 7000,
    bookable: false,
  },
  {
    id: "veneers",
    name: "Veneers",
    description:
      "Dental veneers are thin restorations placed over the front surfaces of teeth to improve their appearance, shape, or color. The appropriate treatment depends on your teeth, oral health, and the dentist's assessment.",
    durationMinutes: 60,
    estimatedCost: 0,
  },
  {
    id: "dental-implants",
    name: "Dental Implant",
    description:
      "Dental implants are dental restorations that replace missing teeth using an implant placed in the jawbone to support a replacement tooth or prosthesis. Suitability depends on your oral health, bone condition, and the dentist's assessment.",
    durationMinutes: 90,
    estimatedCost: 100000,
  },
  {
    id: "gum-contouring",
    name: "Gum Contouring",
    description: "Gum contouring to reshape gum tissue. The dentist confirms whether this treatment is appropriate after an exam.",
    durationMinutes: 60,
    estimatedCost: 0,
  },
];

function isPublicBookableService(service) {
  return Boolean(service) && service.bookable !== false;
}

/** Patient catalog omits marketing copy, duration display fields, and inactive services. */
function mapCatalogService(service) {
  return {
    id: service.id,
    name: service.name,
    description: service.description || "",
    estimatedCost: service.estimatedCost,
    durationMinutes: Number(service.durationMinutes) || 30,
  };
}

function publicCatalogServices() {
  return SERVICES.filter(isPublicBookableService).map(mapCatalogService);
}

const DENTISTS = [
  {
    id: "dr-sarah-cruz",
    name: "Dr. Sarah Cruz",
    specialty: "Orthodontics and Dentofacial Orthopedics",
  },
  {
    id: "dr-sarah-mitchell",
    name: "Dr. Sarah Mitchell",
    specialty: "General & Cosmetic Dentistry",
  },
  {
    id: "dr-james-reyes",
    name: "Dr. James Reyes",
    specialty: "Endodontics & Restorative Care",
  },
  {
    id: "dr-ana-santos",
    name: "Dr. Ana Santos",
    specialty: "Orthodontics",
  },
];

const QUEUE_STEPS = [
  { id: "checked_in", label: "Checked In" },
  { id: "waiting", label: "Waiting" },
  { id: "preparing", label: "Preparing" },
  { id: "dentist", label: "Dentist" },
  { id: "completed", label: "Completed" },
];

const ALLOWED_UPLOAD_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function requirePatient(req, res, next) {
  // Auth subject (guardian) must be a patient; effective user is also a patient when acting-as.
  const principalRole = (req.authUser?.role || req.user?.role || "").toLowerCase();
  if (principalRole !== "patient") {
    return res.status(403).json({ message: "This portal is available to patient accounts only." });
  }

  next();
}

function userIdFor(req) {
  // Effective patient: dependent when guardian is acting-as, otherwise principal.
  return String(req.user.id);
}

function principalUserIdFor(req) {
  return String(req.authUser?.id || req.user.id);
}

function isActingAsDependent(req) {
  return Boolean(req.actingAs && req.actAsUserId);
}

function rejectIfActingAs(req, res, actionLabel = "do that") {
  if (!isActingAsDependent(req)) {
    return false;
  }
  res.status(403).json({
    message: `Switch back to your principal account to ${actionLabel}.`,
    code: "ACT_AS_REQUIRED_CLEAR",
  });
  return true;
}

async function findApprovedOwnedDependent(db, guardianUserId, dependentUserId) {
  try {
    return await db.query(
      `SELECT id
       FROM patient_portal_dependents
       WHERE guardian_user_id::text = $1
         AND dependent_user_id::text = $2
         AND LOWER(COALESCE(approval_status, 'approved')) = 'approved'
         AND removed_at IS NULL
       LIMIT 1`,
      [guardianUserId, dependentUserId]
    );
  } catch (error) {
    if (error?.code === "42703") {
      return db.query(
        `SELECT id
         FROM patient_portal_dependents
         WHERE guardian_user_id::text = $1
           AND dependent_user_id::text = $2
           AND LOWER(COALESCE(approval_status, 'approved')) = 'approved'
         LIMIT 1`,
        [guardianUserId, dependentUserId]
      );
    }
    if (error?.code === "42P01") {
      const missing = new Error("Dependents are not available. Run npm run migrate:paper-gaps.");
      missing.status = 503;
      throw missing;
    }
    throw error;
  }
}

function formatPortalUser(user) {
  const firstName = user.first_name || user.firstName || "";
  const lastName = user.last_name || user.lastName || "";
  return {
    id: user.id,
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim() || user.fullName || user.email || "Patient",
    email: user.email || "",
    phone: user.phone || null,
    role: user.role || "patient",
    status: String(user.status || "active").toLowerCase(),
    isVerified: user.is_verified ?? user.isVerified,
  };
}

function stringValue(value, maxLength = 500) {
  if (typeof value === "number" && Number.isFinite(value)) {
    value = String(value);
  }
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
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function serializePortalProfile(row = {}) {
  const dateOfBirth = patientData.calendarDate(row.date_of_birth) || null;
  const birthDate = patientData.calendarDate(row.birth_date) || dateOfBirth;
  return {
    ...row,
    date_of_birth: dateOfBirth,
    birth_date: birthDate || null,
    gender: patientData.normalizeSex(row.gender) || row.gender || "",
    age: patientData.ageFromDateOfBirth(dateOfBirth),
  };
}

function isTime(value) {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = normalizeTime(value);
  return Boolean(normalized) && /^\d{2}:\d{2}$/.test(normalized);
}

function localTodayIso() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isPastDate(value) {
  if (!isIsoDate(value)) {
    return true;
  }

  return value < localTodayIso();
}

function resultCount(row, key) {
  return Number.parseInt(row?.[key] || "0", 10);
}

function queueSteps(status) {
  const currentIndex = Math.max(
    0,
    QUEUE_STEPS.findIndex((step) => step.id === status)
  );

  return QUEUE_STEPS.map((step, index) => ({
    ...step,
    state: index < currentIndex ? "complete" : index === currentIndex ? "current" : "upcoming",
  }));
}

function normalizeIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    return text.slice(0, 10);
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString().slice(0, 10);
}

function normalizeTime(value) {
  if (value == null) return null;
  const text = String(value).trim();
  const match = text.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

function mapAppointment(appointment, queueStatus) {
  if (!appointment) {
    return null;
  }

  const overlay = appointmentLifecycle.overlayAppointmentStatus(appointment.status, queueStatus);
  const visitType = appointmentLifecycle.visitTypeFromAppointment(appointment);
  const closedQueue = ["cancelled", "not_served", "needs_review", "completed", "no_show"].includes(
    String(queueStatus || "").toLowerCase()
  );
  const activeQueue = closedQueue ? null : queueStatus;
  const historySection = appointmentLifecycle.historySectionForAppointment({
    appointmentDate: normalizeIsoDate(appointment.appointment_date) || appointment.appointment_date,
    overlay,
  });

  // Patient-facing appointment payload intentionally omits assigned dentist.
  // Dentist assignment remains stored internally for staff/dentist workflows.
  return {
    id: appointment.id,
    serviceId: appointment.service_id || null,
    serviceIds: (appointment.services || []).map((service) => service.id).filter(Boolean),
    services: appointment.services || [],
    durationMinutes: Number(appointment.duration_minutes) || null,
    treatment: appointment.service_name,
    service: appointment.service_name,
    date: normalizeIsoDate(appointment.appointment_date),
    time: normalizeTime(appointment.appointment_time),
    branchId: appointment.branch_id || null,
    branchName: appointment.branch_name || null,
    branchCode: appointment.branch_code || null,
    branchStatus: appointment.branch_status || null,
    branchIsMain: appointment.is_main == null ? null : Boolean(appointment.is_main),
    location: appointment.clinic_location,
    coverage: appointment.coverage_type,
    coverageType: appointment.coverage_type,
    hmoProvider: appointment.hmo_provider,
    hmoCompanyName: appointment.hmo_company_name || null,
    hmoBirthDate: normalizeIsoDate(appointment.hmo_birth_date),
    hmoVerificationStatus: appointment.hmo_verification_status || "not_applicable",
    estimatedCost: Number(appointment.estimated_cost),
    status: overlay.status || appointment.status,
    statusLabel: overlay.statusLabel,
    historySection,
    visitType,
    visitTypeLabel: appointmentLifecycle.visitTypeLabel(visitType),
    visitOrigin: appointment.visit_origin || visitType,
    queueStatus: queueStatus || null,
    queueOutcome: overlay.queueOutcome,
    notes: appointment.notes,
    cancellationReason: appointment.cancellation_reason || null,
    cancelledAt: appointment.cancelled_at || null,
    cancelledBy: appointment.cancelled_by || null,
    rescheduledFromId: appointment.rescheduled_from_id || null,
    rescheduledToId: appointment.rescheduled_to_id || null,
    canCancel: !closedQueue && appointmentLifecycle.canPatientCancel(appointment.status, activeQueue),
    canReschedule: !closedQueue && appointmentLifecycle.canPatientReschedule(appointment.status, activeQueue),
  };
}

async function appointmentsWithBookingLimits(db, userId, rows) {
  const appointments = await mapAppointmentsWithQueue(db, rows);
  const ownerIds = [...new Set(rows.map((row) => String(row.user_id || userId)))];
  const byOwner = new Map();
  for (const ownerId of ownerIds) {
    byOwner.set(ownerId, await bookingLimits.summarizeForPatient(db, ownerId));
  }
  const sessionLimits =
    byOwner.get(String(userId)) || (await bookingLimits.summarizeForPatient(db, userId));
  return {
    appointments: appointments.map((row, index) => {
      const ownerLimits = byOwner.get(String(rows[index]?.user_id || userId)) || sessionLimits;
      return {
        ...row,
        canCancel: Boolean(row.canCancel) && ownerLimits.canCancel,
      };
    }),
    bookingLimits: sessionLimits,
  };
}

async function mapAppointmentsWithQueue(db, rows) {
  const appointmentIds = rows.map((row) => row.id);
  const queueByAppointment = new Map();
  if (appointmentIds.length) {
    try {
      const queueResult = await db.query(
        `SELECT DISTINCT ON (appointment_id) appointment_id, status
         FROM patient_portal_queue_entries
         WHERE appointment_id = ANY($1::bigint[])
         ORDER BY appointment_id, checked_in_at DESC`,
        [appointmentIds]
      );
      for (const row of queueResult.rows) {
        queueByAppointment.set(String(row.appointment_id), row.status);
      }
    } catch (queueError) {
      if (queueError.code !== "42P01" && queueError.code !== "42703") {
        console.warn("Appointment queue flags skipped:", queueError.message);
      }
    }
  }
  const decorated = await appointmentBookingServices.decorateRows(db, rows);
  return decorated.map((row) => mapAppointment(row, queueByAppointment.get(String(row.id))));
}

function createPatientPortalRouter({
  db,
  authenticateToken,
  uploadDirectory = path.join(process.cwd(), "uploads", "patient-portal"),
  notifyStaff = async () => {},
  notifyAdmin = async () => {},
  notifyDentist = async () => {},
  clinicSms = null,
  jwtSecret = null,
}) {
  const router = express.Router();
  fs.mkdirSync(uploadDirectory, { recursive: true });
  const sessionJwtSecret = jwtSecret || resolveAppSecrets(process.env).jwtSecret;

  function signPatientSessionToken(principalId, actAsUserId = null, passwordChangedAt = null) {
    return jwt.sign(
      accessTokenPayload({
        id: String(principalId),
        role: "patient",
        passwordChangedAt,
        actAsUserId,
      }),
      sessionJwtSecret,
      { expiresIn: "8h" }
    );
  }

  async function recordGuardianSessionEvent(principalId, eventType, detail, req) {
    try {
      await db.query(
        `INSERT INTO patient_portal_login_activity (
           user_id, event_type, ip_address, user_agent
         ) VALUES ($1, $2, $3, $4)`,
        [
          String(principalId),
          eventType,
          req.ip || req.socket?.remoteAddress || null,
          `${detail || ""} | ${req.get("user-agent") || ""}`.slice(0, 500),
        ]
      );
    } catch (error) {
      if (error.code !== "42P01") {
        console.warn("Unable to record guardian session event:", error.message);
      }
    }
  }

  async function notifyClinicStaff(notification) {
    try {
      await notifyStaff(notification);
    } catch (error) {
      // An operational patient action should not fail because the separate
      // staff notification feed is temporarily unavailable.
      console.warn("Unable to notify staff:", error.message);
    }
  }

  async function notifyClinicAdmins(notification) {
    try {
      await notifyAdmin(notification);
    } catch (error) {
      console.warn("Unable to notify admins:", error.message);
    }
  }

  async function notifyClinicDentists(notification) {
    try {
      await notifyDentist(notification);
    } catch (error) {
      console.warn("Unable to notify dentists:", error.message);
    }
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDirectory),
      filename: (_req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();
        callback(null, `${crypto.randomUUID()}${extension}`);
      },
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (!ALLOWED_UPLOAD_TYPES.has(file.mimetype)) {
        return callback(new Error("Only PDF, JPG, and PNG documents are accepted."));
      }
      callback(null, true);
    },
  });

  const medicalUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDirectory),
      filename: (_req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();
        callback(null, `${crypto.randomUUID()}${extension}`);
      },
    }),
    limits: { fileSize: medicalDocuments.MAX_UPLOAD_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (!medicalDocuments.ALLOWED_MIME.has(file.mimetype)) {
        return callback(new Error("Only PDF, JPG, and PNG documents are accepted."));
      }
      callback(null, true);
    },
  });

  router.use(authenticateToken, requirePatient);
  attachDentalAuthorizationRoutes(router, { db, role: "patient" });

  router.get("/prescriptions", async (req, res) => {
    try {
      const list = await prescriptions.listForPatientUser(db, userIdFor(req));
      return res.json({ prescriptions: list });
    } catch (error) {
      console.error("Patient prescriptions list error:", error.message);
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to load your prescriptions.",
      });
    }
  });

  router.get("/prescriptions/:id/pdf", async (req, res) => {
    try {
      const userId = userIdFor(req);
      await prescriptions.assertPatientOwnsPrescription(db, userId, req.params.id);
      const { filePath, storedName } = await prescriptions.generateOrRetrievePdf(db, {
        actorId: userId,
        actorRole: "patient",
        prescriptionId: req.params.id,
        uploadDirectory,
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${storedName || "prescription.pdf"}"`
      );
      return fs.createReadStream(filePath).pipe(res);
    } catch (error) {
      const status = Number(error.status) || 500;
      if (status >= 500) {
        console.error("Patient prescription PDF error:", error.message);
      }
      return res.status(status).json({
        message: error.status ? error.message : "Unable to open this prescription.",
      });
    }
  });

  router.get("/catalog", async (_req, res) => {
    let clinicServices = resolveCatalog(null).publicServices;
    try {
      clinicServices = (await loadApprovedClinicCatalog(db)).publicServices;
    } catch {
      clinicServices = resolveCatalog(null).publicServices;
    }
    res.json({
      services: publicCatalogServices(),
      medicalDocumentTypes: medicalDocuments.MEDICAL_DOCUMENT_TYPES,
      dentists: DENTISTS,
      hmoProviders: APPROVED_HMO_PROVIDERS.map((provider) => ({
        id: provider.id,
        name: provider.name,
        filipinoDoctors: Boolean(provider.filipinoDoctors),
      })),
      clinicServices,
    });
  });

  router.get("/branches", async (_req, res) => {
    try {
      return res.json(await patientBranchBooking.publicBranchChoices(db));
    } catch (error) {
      console.error("Patient branches error:", error.message);
      return res.status(500).json({ message: "Unable to load clinic branches." });
    }
  });

  router.get("/availability", async (req, res) => {
    const date = stringValue(req.query.date, 10);
    if (!clinicSchedule.isIsoDate(date)) {
      return res.status(400).json({ message: "Provide a valid appointment date." });
    }
    try {
      const availability = await patientBranchBooking.availabilityForBranch(db, {
        date,
        branchId: req.query.branchId,
        durationMinutes: Number.parseInt(req.query.durationMinutes, 10) || 0,
      });
      return res.json(availability);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Patient availability error:", error.message);
      return res.status(500).json({ message: "Unable to load appointment availability." });
    }
  });

  router.get("/session", async (req, res) => {
    return res.json({
      user: formatPortalUser(req.user),
      session: {
        actingAs: isActingAsDependent(req),
        principal: formatPortalUser(req.authUser || req.user),
        actAsUserId: req.actAsUserId || null,
      },
    });
  });

  router.post("/session/act-as", async (req, res) => {
    const principalId = principalUserIdFor(req);
    const dependentUserId = stringValue(req.body?.dependentUserId || req.body?.userId, 120);

    if (!dependentUserId) {
      return res.status(400).json({ message: "Choose a linked dependent to switch into." });
    }
    if (dependentUserId === principalId) {
      return res.status(400).json({ message: "You are already on your principal account." });
    }

    try {
      const link = await findApprovedOwnedDependent(db, principalId, dependentUserId);
      if (!link.rows.length) {
        return res.status(403).json({
          message: "You can only switch into dependents linked on Family.",
        });
      }

      const dependentResult = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, is_verified
         FROM users
         WHERE id::text = $1
           AND LOWER(role) = 'patient'
           AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1`,
        [dependentUserId]
      );
      if (!dependentResult.rows.length) {
        return res.status(404).json({ message: "Dependent patient account was not found." });
      }

      const dependent = dependentResult.rows[0];
      const status = String(dependent.status || "active").toLowerCase();
      if (["inactive", "disabled", "suspended", "rejected"].includes(status)) {
        return res.status(403).json({ message: "That dependent account is not active." });
      }

      const principalResult = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, is_verified, password_changed_at
         FROM users WHERE id::text = $1 LIMIT 1`,
        [principalId]
      );
      const principal = principalResult.rows[0] || req.authUser || req.user;
      const token = signPatientSessionToken(principalId, dependentUserId, principal.password_changed_at);
      await recordGuardianSessionEvent(
        principalId,
        "act_as_start",
        `dependent=${dependentUserId}`,
        req
      );

      return res.json({
        message: `Switched to ${formatPortalUser(dependent).fullName}'s account.`,
        token,
        user: formatPortalUser(dependent),
        session: {
          actingAs: true,
          principal: formatPortalUser(principal),
          actAsUserId: String(dependentUserId),
        },
      });
    } catch (error) {
      if (error?.code === "42P01") {
        return res.status(503).json({
          message: "Dependents are not available. Run npm run migrate:paper-gaps.",
        });
      }
      console.error("Patient act-as error:", error.message);
      return res.status(500).json({ message: "Unable to switch into that dependent account." });
    }
  });

  router.post("/session/clear", async (req, res) => {
    const principalId = principalUserIdFor(req);
    try {
      const principalResult = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, is_verified, password_changed_at
         FROM users WHERE id::text = $1 LIMIT 1`,
        [principalId]
      );
      if (!principalResult.rows.length) {
        return res.status(401).json({ message: "Principal account was not found." });
      }

      const principal = principalResult.rows[0];
      const token = signPatientSessionToken(principalId, null, principal.password_changed_at);
      if (isActingAsDependent(req)) {
        await recordGuardianSessionEvent(
          principalId,
          "act_as_end",
          `dependent=${req.actAsUserId}`,
          req
        );
      }

      return res.json({
        message: "Switched back to your principal account.",
        token,
        user: formatPortalUser(principal),
        session: {
          actingAs: false,
          principal: formatPortalUser(principal),
          actAsUserId: null,
        },
      });
    } catch (error) {
      console.error("Patient clear act-as error:", error.message);
      return res.status(500).json({ message: "Unable to switch back to your account." });
    }
  });

  router.get("/dashboard", async (req, res) => {
    const userId = userIdFor(req);

    try {
      const [
        userResult,
        appointmentResult,
        appointmentCountResult,
        queueResult,
        profileResult,
        notificationResult,
        recentNotificationResult,
        preferenceResult,
      ] = await Promise.all([
        db.query(
          `SELECT id, first_name, last_name, email, phone, is_verified
           FROM users
           WHERE id = $1`,
          [userId]
        ),
        db.query(
          `SELECT *
           FROM patient_portal_appointments
           WHERE user_id = $1
             AND (
               (appointment_date >= ${dashboardOps.clinicDateSql()} AND status IN ('pending', 'confirmed'))
               OR (appointment_date = ${dashboardOps.clinicDateSql()} AND status = 'checked_in')
             )
           ORDER BY appointment_date, appointment_time
           LIMIT 1`,
          [userId]
        ),
        db.query(
          `SELECT
             COUNT(*) FILTER (
               WHERE (
                 (appointment_date >= ${dashboardOps.clinicDateSql()} AND status IN ('pending', 'confirmed'))
                 OR (appointment_date = ${dashboardOps.clinicDateSql()} AND status = 'checked_in')
               )
             ) AS active_appointments,
             COUNT(*) FILTER (WHERE status = 'completed') AS completed_visits
           FROM patient_portal_appointments
           WHERE user_id = $1`,
          [userId]
        ),
        db.query(
          `SELECT queue.token, queue.position, queue.status, queue.estimated_wait_minutes, queue.appointment_id,
                  queue.branch_id, queue.check_in_method, appointment.service_name, appointment.notes,
                  appointment.dentist_id, appointment.visit_origin
           FROM patient_portal_queue_entries AS queue
           LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
           WHERE queue.user_id = $1
             AND ${dashboardOps.activeQueueTodaySql("queue")}
           ORDER BY queue.checked_in_at DESC
           LIMIT 1`,
          [userId]
        ).catch(async (error) => {
          if (error.code !== "42703" && error.code !== "42P01") throw error;
          return db.query(
            `SELECT token, position, status, estimated_wait_minutes
             FROM patient_portal_queue_entries AS queue
             WHERE queue.user_id = $1
               AND ${dashboardOps.activeQueueTodaySql("queue")}
             ORDER BY queue.checked_in_at DESC
             LIMIT 1`,
            [userId]
          );
        }),
        db.query(
          `SELECT oral_health_score, last_cleaning, next_checkup,
                  hmo_provider, hmo_status, hmo_verified_at, membership_tier
           FROM patient_portal_profiles
           WHERE user_id = $1`,
          [userId]
        ),
        db.query(
          `SELECT COUNT(*) FILTER (WHERE read_at IS NULL) AS unread_count
           FROM patient_portal_notifications
           WHERE user_id = $1`,
          [userId]
        ),
        db.query(
          `SELECT id, type, title, body, entity_type, entity_id, read_at, created_at
           FROM patient_portal_notifications
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 5`,
          [userId]
        ).catch(async (error) => {
          if (error.code !== "42703") throw error;
          return db.query(
            `SELECT id, type, title, body, read_at, created_at
             FROM patient_portal_notifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT 5`,
            [userId]
          );
        }),
        db.query(
          `SELECT COALESCE(notify_sms, TRUE) AS notify_sms,
                  COALESCE(notify_appointment_sms, TRUE) AS notify_appointment_sms,
                  COALESCE(notify_queue_sms, TRUE) AS notify_queue_sms
           FROM patient_portal_notification_preferences
           WHERE user_id = $1
           LIMIT 1`,
          [userId]
        ).catch((error) => {
          if (error?.code === "42P01" || error?.code === "42703") {
            return { rows: [] };
          }
          throw error;
        }),
      ]);

      if (userResult.rows.length === 0) {
        return res.status(404).json({ message: "Patient account not found." });
      }

      const user = userResult.rows[0];
      const profile = profileResult.rows[0] || {};
      const queue = ["checked_in", "waiting", "preparing", "dentist"].includes(
        String(queueResult.rows[0]?.status || "").toLowerCase()
      )
        ? queueResult.rows[0]
        : null;
      const aiSettings = await loadAiSettings(db).catch(() => null);
      const waitEnabled = aiSettings ? isAiFeatureEnabled(aiSettings, "waitingTimePrediction") : true;
      const queueBoard = await loadPatientQueueBoard(db, { userId, waitEnabled }).catch(() => ({
        current: null,
        entries: [],
        lastUpdatedAt: null,
      }));
      const counts = appointmentCountResult.rows[0];
      const smsPrefs = preferenceResult.rows[0] || {};
      let wellness = {
        hasAssessment: false,
        oralHealthScore: null,
        lastCleaning: null,
        nextCheckup: null,
        assessmentDate: null,
        clinicalNotes: "",
      };
      try {
        const snapshot = await dentalWellness.getPortalWellness(db, userId);
        wellness = {
          hasAssessment: Boolean(snapshot.hasAssessment),
          oralHealthScore: snapshot.hasAssessment ? snapshot.oralHealthScore : null,
          lastCleaning: snapshot.hasAssessment ? snapshot.lastCleaning || null : null,
          nextCheckup: snapshot.hasAssessment ? snapshot.nextCheckup : null,
          assessmentDate: snapshot.hasAssessment ? snapshot.assessmentDate : null,
          clinicalNotes: snapshot.hasAssessment ? snapshot.clinicalNotes || "" : "",
        };
      } catch (wellnessError) {
        if (wellnessError?.code !== "42P01" && wellnessError?.code !== "42703") {
          throw wellnessError;
        }
      }

      return res.json({
        patient: {
          id: user.id,
          firstName: user.first_name,
          lastName: user.last_name,
          fullName: `${user.first_name || ""} ${user.last_name || ""}`.trim(),
          email: user.email,
          phone: user.phone,
          verified: user.is_verified,
          membershipTier: profile.membership_tier || "Premium Patient",
        },
        nextAppointment: mapAppointment(appointmentResult.rows[0]),
        metrics: {
          activeAppointments: resultCount(counts, "active_appointments"),
          completedVisits: resultCount(counts, "completed_visits"),
          queueToken: queue?.token || null,
          hmoStatus: profile.hmo_status || "not_enrolled",
          hmoProvider: profile.hmo_provider || null,
          hmoVerifiedAt: profile.hmo_verified_at || null,
        },
        wellness,
        queue: queue
          ? {
              token: queue.token,
              position: queue.position,
              status: queue.status,
              visitType: appointmentLifecycle.visitTypeFromAppointment(queue),
              visitTypeLabel: appointmentLifecycle.visitTypeLabel(
                appointmentLifecycle.visitTypeFromAppointment(queue)
              ),
              estimatedWaitMinutes: waitEnabled ? queue.estimated_wait_minutes : null,
              waitEstimate:
                queueBoard.current?.waitEstimate ||
                (queueBoard.entries || []).find((row) => row.isCurrentPatient)?.waitEstimate ||
                null,
              isCurrentPatient: true,
            }
          : null,
        queueBoard: {
          current: queueBoard.current || null,
          entries: queueBoard.entries || [],
          lastUpdatedAt: queueBoard.lastUpdatedAt || null,
        },
        unreadNotifications: resultCount(notificationResult.rows[0], "unread_count"),
        recentNotifications: recentNotificationResult.rows.map((row) => mapPatientNotification(row)),
        smsPreferences: {
          notifySms: smsPrefs.notify_sms !== false,
          notifyAppointmentSms: smsPrefs.notify_appointment_sms !== false,
          notifyQueueSms: smsPrefs.notify_queue_sms !== false,
        },
      });
    } catch (error) {
      console.error("Patient dashboard error:", error.message);
      return res.status(500).json({ message: "Unable to load the patient dashboard." });
    }
  });

  router.get("/appointments", async (req, res) => {
    const userId = userIdFor(req);
    const status = stringValue(req.query.status, 32);
    const params = [userId];
    let statusClause = "";
    let fallbackStatusClause = "";

    if (status && ["pending", "confirmed", "checked_in", "completed", "cancelled", "rescheduled", "no_show"].includes(status)) {
      params.push(status);
      statusClause = ` AND appointments.status = $${params.length}`;
      fallbackStatusClause = ` AND status = $${params.length}`;
    }

    try {
      const result = await db.query(
        `SELECT appointments.*,
                branch.name AS branch_name,
                branch.branch_code,
                branch.status AS branch_status,
                branch.is_main
         FROM patient_portal_appointments AS appointments
         LEFT JOIN clinic_branches AS branch ON branch.id = appointments.branch_id
         WHERE (
           appointments.user_id = $1
           OR appointments.user_id IN (
             SELECT dependent_user_id
             FROM patient_portal_dependents
             WHERE guardian_user_id = $1
               AND dependent_user_id IS NOT NULL
               AND LOWER(COALESCE(approval_status, 'approved')) = 'approved'
               AND removed_at IS NULL
           )
         )${statusClause}
         ORDER BY appointments.appointment_date DESC, appointments.appointment_time DESC NULLS LAST`,
        params
      );

      return res.json(await appointmentsWithBookingLimits(db, userId, result.rows));
    } catch (error) {
      if (error?.code === "42703") {
        try {
          const fallback = await db.query(
            `SELECT appointments.*,
                    branch.name AS branch_name,
                    branch.branch_code,
                    branch.status AS branch_status,
                    branch.is_main
             FROM patient_portal_appointments AS appointments
             LEFT JOIN clinic_branches AS branch ON branch.id = appointments.branch_id
             WHERE (
               appointments.user_id = $1
               OR appointments.user_id IN (
                 SELECT dependent_user_id
                 FROM patient_portal_dependents
                 WHERE guardian_user_id = $1
                   AND dependent_user_id IS NOT NULL
                   AND LOWER(COALESCE(approval_status, 'approved')) = 'approved'
               )
             )${statusClause}
             ORDER BY appointments.appointment_date DESC, appointments.appointment_time DESC NULLS LAST`,
            params
          );
          return res.json(await appointmentsWithBookingLimits(db, userId, fallback.rows));
        } catch (fallbackError) {
          console.error("Patient appointments error:", fallbackError.message);
          return res.status(500).json({ message: "Unable to load appointments." });
        }
      }
      if (error?.code === "42P01") {
        // Dependents table missing — fall back to self-only appointments.
        try {
          const fallback = await db.query(
            `SELECT appointments.*,
                    branch.name AS branch_name,
                    branch.branch_code,
                    branch.status AS branch_status,
                    branch.is_main
             FROM patient_portal_appointments AS appointments
             LEFT JOIN clinic_branches AS branch ON branch.id = appointments.branch_id
             WHERE appointments.user_id = $1${fallbackStatusClause.replaceAll("status", "appointments.status")}
             ORDER BY appointments.appointment_date DESC, appointments.appointment_time DESC NULLS LAST`,
            params
          );
          return res.json(await appointmentsWithBookingLimits(db, userId, fallback.rows));
        } catch (fallbackError) {
          console.error("Patient appointments error:", fallbackError.message);
          return res.status(500).json({ message: "Unable to load appointments." });
        }
      }
      console.error("Patient appointments error:", error.message);
      return res.status(500).json({ message: "Unable to load appointments." });
    }
  });

  router.post("/appointments", async (req, res) => {
    const actorUserId = userIdFor(req);
    const guardianUserId = principalUserIdFor(req);
    const {
      serviceId,
      serviceIds,
      dentistId,
      appointmentDate,
      appointmentTime,
      coverageType,
      hmoProvider,
      hmoMemberNumber,
      hmoCompanyName,
      hmoBirthDate,
      authorizationDocumentId,
      medicalDocumentId,
      notes,
      forPatientUserId,
      dependentUserId,
    } = req.body || {};

    let userId = actorUserId;
    const bookingFor =
      stringValue(forPatientUserId || dependentUserId, 120) || actorUserId;

    let selectedServices;
    try {
      selectedServices = appointmentBookingServices.resolveSelectedServices(
        appointmentBookingServices.requestedServiceIds({ serviceId, serviceIds }),
        SERVICES.filter(isPublicBookableService)
      );
    } catch (selectionError) {
      return res.status(selectionError.status || 400).json({ message: selectionError.message });
    }
    const service = {
      ...appointmentBookingServices.primaryService(selectedServices),
      name: appointmentBookingServices.compoundServiceName(selectedServices),
      estimatedCost: appointmentBookingServices.totalEstimatedCost(selectedServices),
      durationMinutes: appointmentBookingServices.totalDurationMinutes(selectedServices),
    };
    const normalizedCoverage = coverageType === "hmo" ? "hmo" : coverageType === "self_pay" ? "self_pay" : null;
    const requestedTime = appointmentTime == null || String(appointmentTime).trim() === "" ? null : String(appointmentTime);
    const normalizedAppointmentTime = requestedTime == null ? null : normalizeTime(requestedTime);

    if (!isPublicBookableService(service)) {
      return res.status(400).json({ message: "Please select a treatment." });
    }
    if (!isIsoDate(appointmentDate)) {
      return res.status(400).json({ message: "Please choose a valid appointment date." });
    }
    if (!normalizedAppointmentTime) {
      return res.status(400).json({ message: "Choose an available appointment time." });
    }
    if (!normalizedCoverage) {
      return res.status(400).json({ message: "Please choose a coverage option." });
    }

    if (isPastDate(appointmentDate)) {
      return res.status(400).json({ message: "Appointments must be scheduled for a future date." });
    }

    const normalizedProvider = stringValue(hmoProvider, 120);
    const normalizedMemberNumber = stringValue(hmoMemberNumber, 120);
    const normalizedCompanyName = stringValue(hmoCompanyName, 160);
    const normalizedBirthDate = isIsoDate(hmoBirthDate) ? hmoBirthDate : null;
    if (
      normalizedCoverage === "hmo" &&
      (!normalizedProvider || !normalizedMemberNumber || !normalizedCompanyName || !normalizedBirthDate)
    ) {
      return res.status(400).json({
        message: "HMO provider, member number, company name, and birth date are required for HMO coverage.",
      });
    }
    if (
      normalizedCoverage === "hmo" &&
      !APPROVED_HMO_PROVIDERS.some((provider) => provider.name === normalizedProvider)
    ) {
      return res.status(400).json({
        message: "Select an approved HMO provider. Clinic staff must still verify eligibility and coverage.",
      });
    }

    const hmoVerificationStatus =
      normalizedCoverage === "hmo" ? "pending_verification" : "not_applicable";

    try {
      if (isActingAsDependent(req)) {
        // While switched into a dependent, bookings always belong to that account.
        userId = actorUserId;
      } else if (bookingFor !== actorUserId) {
        const link = await findApprovedOwnedDependent(db, guardianUserId, bookingFor);
        if (!link.rows.length) {
          return res.status(403).json({
            message: "You can only book for approved dependents linked to your account.",
          });
        }
        userId = bookingFor;
      }

      if (authorizationDocumentId) {
        const documentResult = await db.query(
          `SELECT id
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = 'hmo_authorization'`,
          [authorizationDocumentId, actorUserId]
        );
        if (documentResult.rows.length === 0) {
          return res.status(400).json({ message: "The HMO authorization document is not available." });
        }
      }

      if (medicalDocumentId) {
        const medicalResult = await db.query(
          `SELECT id
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = $3`,
          [medicalDocumentId, userId, medicalDocuments.DOCUMENT_TYPE]
        );
        if (medicalResult.rows.length === 0) {
          return res.status(400).json({ message: "The medical document is not available for this patient." });
        }
      }

      const bookingNote =
        userId !== guardianUserId || isActingAsDependent(req)
          ? [stringValue(notes, 1100), `(Booked by guardian account ${guardianUserId})`]
              .filter(Boolean)
              .join(" ")
              .slice(0, 1200)
          : stringValue(notes, 1200);

      const explicitDentist =
        dentistId && DENTISTS.find((item) => item.id === dentistId)
          ? DENTISTS.find((item) => item.id === dentistId)
          : null;
      const booked = await patientBranchBooking.createBooking(db, {
        userId,
        service,
        services: selectedServices,
        appointmentDate,
        appointmentTime: normalizedAppointmentTime,
        coverageType: normalizedCoverage,
        hmoProvider: normalizedCoverage === "hmo" ? normalizedProvider : null,
        hmoMemberNumber: normalizedCoverage === "hmo" ? normalizedMemberNumber : null,
        hmoCompanyName: normalizedCoverage === "hmo" ? normalizedCompanyName : null,
        hmoBirthDate: normalizedCoverage === "hmo" ? normalizedBirthDate : null,
        hmoVerificationStatus,
        authorizationDocumentId: authorizationDocumentId || null,
        notes: bookingNote,
        branchId: req.body?.branchId,
        dentist: explicitDentist,
        catalog: DENTISTS,
      });
      const savedAppointment = {
        ...booked.appointment,
        branch_name: booked.branch?.name || null,
        branch_code: booked.branch?.branchId || null,
        branch_status: booked.branch?.status || null,
        is_main: booked.branch?.isMain ?? null,
      };
      if (normalizedCoverage === "hmo") {
        try {
          const synced = await hmoVerification.syncAppointmentCoverage(db, savedAppointment);
          savedAppointment.hmo_verification_status = synced.status;
        } catch (coverageError) {
          if (coverageError?.code !== "42P01" && coverageError?.code !== "42703") throw coverageError;
        }
      }
      const when = patientBranchBooking.schedulePhrase(appointmentDate, normalizedAppointmentTime);

      if (medicalDocumentId) {
        try {
          await db.query(
            `UPDATE patient_portal_documents
             SET appointment_id = $1
             WHERE id = $2
               AND user_id = $3
               AND document_type = $4`,
            [savedAppointment.id, medicalDocumentId, userId, medicalDocuments.DOCUMENT_TYPE]
          );
        } catch (linkError) {
          if (linkError.code !== "42703") {
            console.warn("Unable to link medical document to appointment:", linkError.message);
          }
        }
      }

      try {
        await documentUploadConsent.linkConsentToAppointment(db, {
          patientId: userId,
          appointmentId: savedAppointment.id,
          consentId: req.body?.consentId || req.body?.documentUploadConsentId || null,
          documentId: medicalDocumentId || null,
        });
      } catch (consentLinkError) {
        if (consentLinkError?.code !== "42P01" && consentLinkError?.code !== "42703") {
          console.warn("Unable to link document-upload consent to appointment:", consentLinkError.message);
        }
      }

      await insertPatientNotification(db, {
        userId,
        type: "appointment",
        title: "Appointment request received",
        body: `${service.name} with ${savedAppointment.dentist_name} on ${when} is waiting for clinic confirmation.`,
        entityType: "appointment",
        entityId: savedAppointment.id,
      });
      if (userId !== guardianUserId) {
        await insertPatientNotification(db, {
          userId: guardianUserId,
          type: "appointment",
          title: "Dependent appointment submitted",
          body: `You booked ${service.name} for a linked dependent on ${when}.`,
          entityType: "appointment",
          entityId: savedAppointment.id,
        });
      }
      const patientNameResult = await db.query(
        `SELECT CONCAT_WS(' ', first_name, last_name) AS full_name
         FROM users
         WHERE id::text = $1
         LIMIT 1`,
        [userId]
      );
      const patientName = String(patientNameResult.rows[0]?.full_name || "").trim() || "a patient";
      const appointmentId = savedAppointment.id;
      await notifyClinicStaff({
        type: "appointment",
        title: "New Appointment Request",
        body: `New appointment booking from ${patientName}. ${service.name} on ${when}.`,
        entityType: "appointment",
        entityId: appointmentId,
        branchId: savedAppointment.branch_id,
      });
      await notifyClinicAdmins({
        type: "appointment",
        title: "New Appointment Request",
        body: `New appointment booking from ${patientName}. ${service.name} on ${when}.`,
        entityType: "appointment",
        entityId: appointmentId,
      });
      await notifyClinicDentists({
        type: "appointment",
        title: "New Appointment Request",
        body: `New appointment booking from ${patientName}. ${service.name} on ${when}.`,
        entityType: "appointment",
        entityId: appointmentId,
        dentistId: savedAppointment.dentist_id,
        dentistName: savedAppointment.dentist_name,
        branchId: savedAppointment.branch_id,
      });

      return res.status(201).json({
        message:
          userId !== actorUserId
            ? "Dependent appointment request was submitted for clinic confirmation."
            : "Your appointment request was submitted for clinic confirmation.",
        appointment: mapAppointment(savedAppointment),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error.code === "23505") {
        return res.status(409).json({ message: "That time was just booked. Please choose another available slot." });
      }
      console.error("Create appointment error:", error.message);
      return res.status(500).json({ message: "Unable to confirm the appointment." });
    }
  });

  async function loadOwnedAppointment(appointmentId, actorUserId) {
    try {
      const result = await db.query(
        `SELECT appointments.*
         FROM patient_portal_appointments AS appointments
         WHERE appointments.id = $1
           AND ${appointmentLifecycle.appointmentOwnershipSql("appointments")}
         LIMIT 1`,
        [appointmentId, actorUserId]
      );
      return result.rows[0] || null;
    } catch (error) {
      if (error.code !== "42P01") throw error;
      const fallback = await db.query(
        `SELECT *
         FROM patient_portal_appointments
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [appointmentId, actorUserId]
      );
      return fallback.rows[0] || null;
    }
  }

  router.patch("/appointments/:id/cancel", async (req, res) => {
    const actorUserId = userIdFor(req);
    const reason = stringValue(req.body?.reason, 180) || "patient_cancelled";
    try {
      const current = await loadOwnedAppointment(req.params.id, actorUserId);
      if (!current) {
        return res.status(404).json({ message: "A cancellable appointment was not found." });
      }
      const queue = await appointmentLifecycle.loadLatestQueueForAppointment(db, current.id);
      if (!appointmentLifecycle.canPatientCancel(current.status, queue?.status)) {
        const queueStatus = String(queue?.status || "").toLowerCase();
        const reviewBlocked = queueStatus === "needs_review";
        const treatmentBlocked = queueStatus === "dentist";
        return res.status(409).json({
          message: appointmentLifecycle.isTerminalAppointment(current.status)
            ? "This appointment can no longer be cancelled."
            : reviewBlocked
              ? "This visit is waiting for dentist review and cannot be cancelled here."
              : treatmentBlocked
                ? "This visit is already with the dentist and cannot be cancelled here."
                : "This appointment can no longer be cancelled.",
        });
      }

      let result;
      const cancelClient = await db.connect();
      let cancelOpen = false;
      try {
        await cancelClient.query("BEGIN");
        cancelOpen = true;
        await bookingLimits.lockPatientBooking(cancelClient, current.user_id);
        await bookingLimits.assertCanPatientCancel(cancelClient, current.user_id);
        try {
          result = await cancelClient.query(
            `UPDATE patient_portal_appointments
             SET status = 'cancelled',
                 cancellation_reason = $2,
                 cancelled_at = CURRENT_TIMESTAMP,
                 cancelled_by = $3,
                 cancelled_by_role = 'patient',
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
               AND status IN ('pending', 'confirmed', 'checked_in')
             RETURNING *`,
            [current.id, reason, actorUserId]
          );
        } catch (schemaError) {
          if (schemaError.code !== "42703") throw schemaError;
          try {
            result = await cancelClient.query(
              `UPDATE patient_portal_appointments
               SET status = 'cancelled',
                   cancellation_reason = $2,
                   cancelled_at = CURRENT_TIMESTAMP,
                   cancelled_by = $3,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $1
                 AND status IN ('pending', 'confirmed', 'checked_in')
               RETURNING *`,
              [current.id, reason, actorUserId]
            );
          } catch (legacyError) {
            if (legacyError.code !== "42703") throw legacyError;
            result = await cancelClient.query(
              `UPDATE patient_portal_appointments
               SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
               WHERE id = $1
                 AND status IN ('pending', 'confirmed', 'checked_in')
               RETURNING *`,
              [current.id]
            );
          }
        }
        await cancelClient.query("COMMIT");
        cancelOpen = false;
      } catch (cancelError) {
        if (cancelOpen) await cancelClient.query("ROLLBACK").catch(() => {});
        throw cancelError;
      } finally {
        cancelClient.release();
      }

      if (result.rows.length === 0) {
        return res.status(409).json({ message: "This appointment can no longer be cancelled." });
      }

      await appointmentLifecycle.closeQueueForAppointment(db, current.id, "cancelled");
      if (queue?.id) {
        await recordQueueStatusEvent(db, {
          queueEntryId: queue.id,
          fromStatus: queue.status,
          toStatus: "cancelled",
          actorId: actorUserId,
          actorRole: "patient",
        });
      }
      await writeAdminAudit(db, {
        actorId: actorUserId,
        actorName: null,
        actorRole: "patient",
        action: "patient_cancel_appointment",
        targetType: "appointment",
        targetId: String(result.rows[0].id),
        targetLabel: result.rows[0].service_name || `appointment-${result.rows[0].id}`,
        result: "success",
        detail: `Patient cancelled appointment ${result.rows[0].id}. Reason: ${reason}. Queue closed as cancelled, not no-show. Clinical records unchanged.`,
      });
      await notifyClinicStaff({
        type: "appointment",
        title: "Appointment cancellation",
        body: `A patient cancelled ${result.rows[0].service_name} scheduled for ${patientBranchBooking.schedulePhrase(result.rows[0].appointment_date, result.rows[0].appointment_time)}.`,
        entityType: "appointment",
        entityId: result.rows[0].id,
        branchId: result.rows[0].branch_id,
      });
      await notifyClinicDentists({
        type: "appointment",
        title: "Appointment cancellation",
        body: `A patient cancelled ${result.rows[0].service_name} scheduled for ${patientBranchBooking.schedulePhrase(result.rows[0].appointment_date, result.rows[0].appointment_time)}.`,
        entityType: "appointment",
        entityId: result.rows[0].id,
        dentistId: result.rows[0].dentist_id,
        dentistName: result.rows[0].dentist_name,
        branchId: result.rows[0].branch_id,
      });
      if (clinicSms?.handleAppointmentEvent) {
        clinicSms
          .handleAppointmentEvent({
            appointment: result.rows[0],
            action: "cancel",
            actorRole: "patient",
            actorId: actorUserId,
          })
          .catch((smsError) => console.warn("Patient cancel SMS failed:", smsError.message));
      }
      return res.json({
        message: "Your appointment has been cancelled.",
        appointment: mapAppointment(result.rows[0], "cancelled"),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error("Cancel appointment error:", error.message);
      return res.status(500).json({ message: "Unable to cancel the appointment." });
    }
  });

  router.post("/appointments/:id/reschedule", async (req, res) => {
    const actorUserId = userIdFor(req);
    const appointmentDate = stringValue(req.body?.appointmentDate, 10);
    const requestedTime = req.body?.appointmentTime == null || String(req.body.appointmentTime).trim() === ""
      ? null
      : String(req.body.appointmentTime);
    const appointmentTime = requestedTime == null ? null : clinicSchedule.normalizeTime(requestedTime);
    if (!clinicSchedule.isIsoDate(appointmentDate) || !appointmentTime) {
      return res.status(400).json({ message: "Choose an available date and time. Rescheduling stays at this branch." });
    }
    if (req.body?.branchId != null && String(req.body.branchId).trim() !== "") {
      // Branch changes are rejected after the appointment is loaded.
    }

    try {
      const current = await loadOwnedAppointment(req.params.id, actorUserId);
      if (!current) {
        return res.status(404).json({ message: "Appointment not found." });
      }
      if (
        req.body?.branchId != null &&
        String(req.body.branchId).trim() !== "" &&
        current.branch_id != null &&
        String(req.body.branchId) !== String(current.branch_id)
      ) {
        return res.status(409).json({
          message: "Rescheduling stays at the original clinic branch.",
        });
      }
      const queue = await appointmentLifecycle.loadLatestQueueForAppointment(db, current.id);
      if (!appointmentLifecycle.canPatientReschedule(current.status, queue?.status)) {
        return res.status(409).json({
          message: appointmentLifecycle.isTerminalAppointment(current.status)
            ? "This appointment can no longer be rescheduled."
            : "This visit is already with the dentist and cannot be rescheduled here.",
        });
      }

      const sameSlot =
        normalizeIsoDate(current.appointment_date) === appointmentDate &&
        normalizeTime(current.appointment_time) === appointmentTime;
      if (sameSlot) {
        return res.status(400).json({ message: "Choose a different date or time to reschedule." });
      }

      const saved = await patientBranchBooking.rescheduleBooking(db, {
        current,
        appointmentDate,
        appointmentTime,
        catalog: DENTISTS,
      });
      await appointmentLifecycle.closeQueueForAppointment(db, current.id, "no_show");

      if (clinicSms?.handleAppointmentEvent) {
        clinicSms
          .handleAppointmentEvent({
            appointment: saved.appointment,
            previous: saved.original,
            action: "reschedule",
            actorRole: "patient",
            actorId: actorUserId,
          })
          .catch((smsError) => console.warn("Patient reschedule SMS failed:", smsError.message));
      }

      const when = patientBranchBooking.schedulePhrase(appointmentDate, appointmentTime);
      const nextAppointment = mapAppointment(saved.appointment);
      await notifyClinicStaff({
        type: "appointment",
        title: "Appointment rescheduled",
        body: `A patient rescheduled ${current.service_name} to ${when}.`,
        entityType: "appointment",
        entityId: nextAppointment.id,
        branchId: saved.appointment?.branch_id || current.branch_id,
      });
      return res.json({
        message: `${current.service_name} was rescheduled to ${when}.`,
        appointment: nextAppointment,
        originalAppointment: mapAppointment(saved.original),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error?.code === "23505") {
        return res.status(409).json({ message: "That time was just booked. Please choose another available slot." });
      }
      console.error("Reschedule appointment error:", error.message);
      return res.status(500).json({ message: "Unable to reschedule the appointment." });
    }
  });

  router.get("/queue", async (req, res) => {
    const userId = userIdFor(req);

    try {
      const currentResult = await db.query(
          `SELECT queue.id, queue.token, queue.position, queue.status, queue.estimated_wait_minutes,
                  queue.checked_in_at, queue.check_in_method, queue.appointment_id, queue.branch_id,
                  branch.name AS branch_name,
                  appointment.service_name, appointment.notes, appointment.dentist_id, appointment.visit_origin,
                  queue.wait_estimate_min_minutes, queue.wait_estimate_max_minutes, queue.wait_estimate_duration_minutes,
                  queue.wait_estimate_call_start, queue.wait_estimate_call_end, queue.wait_estimate_at
           FROM patient_portal_queue_entries AS queue
           LEFT JOIN clinic_branches AS branch ON branch.id = queue.branch_id
           LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
           WHERE queue.user_id = $1
             AND ${dashboardOps.activeQueueTodaySql("queue")}
           ORDER BY queue.checked_in_at DESC
           LIMIT 1`,
          [userId]
        ).catch(async (error) => {
          if (error.code !== "42703" && error.code !== "42P01") throw error;
          return db.query(
            `SELECT id, token, position, status, estimated_wait_minutes, checked_in_at, appointment_id
             FROM patient_portal_queue_entries AS queue
             WHERE queue.user_id = $1
               AND ${dashboardOps.activeQueueTodaySql("queue")}
             ORDER BY queue.checked_in_at DESC
             LIMIT 1`,
            [userId]
          );
        });
      const currentPreview = currentResult.rows[0] || null;
      const [nowServingResult, preferenceResult] = await Promise.all([
        currentPreview
          ? db.query(
          `SELECT queue.token
           FROM patient_portal_queue_entries AS queue
           LEFT JOIN patient_portal_appointments AS appointment ON appointment.id = queue.appointment_id
           WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
             AND queue.status IN ('dentist', 'preparing')
             AND ($1::bigint IS NULL OR queue.branch_id = $1)
           ORDER BY ${require("../services/branchCheckIn").QUEUE_ORDER_SQL}
           LIMIT 1`,
          [currentPreview.branch_id || null]
        ).catch(async (error) => {
          if (error.code !== "42703") throw error;
          if (!currentPreview) return { rows: [] };
          return db.query(
            `SELECT token
             FROM patient_portal_queue_entries AS queue
             WHERE ${dashboardOps.clinicQueueTodaySql("queue")}
               AND queue.status = 'dentist'
             ORDER BY queue.updated_at DESC NULLS LAST, queue.position ASC
             LIMIT 1`
          );
        })
          : Promise.resolve({ rows: [] }),
        db.query(
          `SELECT notify_queue
           FROM patient_portal_preferences
           WHERE user_id = $1`,
          [userId]
        ),
      ]);

      const current = currentResult.rows[0] || null;
      const nowServing = nowServingResult.rows[0] || null;
      const aiSettings = await loadAiSettings(db).catch(() => null);
      const waitEnabled = aiSettings
        ? isAiFeatureEnabled(aiSettings, "waitingTimePrediction")
        : true;
      let waitEstimate = waitEnabled ? publicWaitEstimate(waitEstimateFromRow(current)) : null;
      const visitProcedures = current
        ? await listTreatmentsForVisit(db, {
            queueEntryId: current.id,
            appointmentId: current.appointment_id || null,
          }).catch(() => [])
        : [];
      const remainingProcedures = visitProcedures.filter((item) =>
        ["in_progress", "planned", "pending"].includes(String(item.status || "").toLowerCase())
      );
      const currentProcedure =
        remainingProcedures.find((item) => String(item.status).toLowerCase() === "in_progress") ||
        remainingProcedures[0] ||
        null;
      const additionalProcedureCount = Math.max(0, remainingProcedures.length - (currentProcedure ? 1 : 0));
      const queueBoard = await loadPatientQueueBoard(db, { userId, waitEnabled }).catch(() => ({
        entries: [],
        lastUpdatedAt: null,
      }));
      const boardSelf =
        (queueBoard.entries || []).find((row) => row.isCurrentPatient) || queueBoard.current || null;
      if (boardSelf?.waitEstimate) {
        waitEstimate = boardSelf.waitEstimate;
      }

      return res.json({
        nowServing: nowServing?.token || null,
        current: current
          ? {
              id: current.id,
              token: current.token,
              queueNumber: current.token,
              position: current.position,
              status: current.status,
              checkInMethod: current.check_in_method || null,
              estimatedWaitMinutes: waitEnabled ? current.estimated_wait_minutes : null,
              estimatedWaitMinMinutes: waitEstimate?.estimatedWaitMinutes?.min ?? null,
              estimatedWaitMaxMinutes: waitEstimate?.estimatedWaitMinutes?.max ?? null,
              estimatedCallStart: waitEstimate?.estimatedCallTime?.start || null,
              estimatedCallEnd: waitEstimate?.estimatedCallTime?.end || null,
              waitEstimate,
              currentProcedure: currentProcedure
                ? { name: currentProcedure.treatment, status: currentProcedure.status }
                : null,
              additionalProcedureCount,
              checkedInAt: current.checked_in_at,
              waitedMinutes: current.checked_in_at
                ? Math.max(
                    0,
                    Math.floor((Date.now() - new Date(current.checked_in_at).getTime()) / 60000)
                  )
                : 0,
              waitedTooLong: appointmentLifecycle.waitedTooLong({
                checkedInAt: current.checked_in_at,
                queueStatus: current.status,
              }),
              appointmentId: current.appointment_id || null,
              visitType: appointmentLifecycle.visitTypeFromAppointment(current),
              visitTypeLabel: appointmentLifecycle.visitTypeLabel(
                appointmentLifecycle.visitTypeFromAppointment(current)
              ),
              branchId: current.branch_id || null,
              branchName: current.branch_name || null,
              steps: queueSteps(current.status),
            }
          : null,
        // Token-only board: no names, treatments, or other personal details.
        queue: queueBoard.entries?.length
          ? queueBoard.entries
          : current
            ? [
                {
                  token: current.token,
                  queueNumber: current.token,
                  status: current.status,
                  estimatedWaitMinutes: waitEnabled ? current.estimated_wait_minutes : null,
                  waitEstimate,
                  isCurrentPatient: true,
                },
              ]
            : [],
        lastUpdatedAt: queueBoard.lastUpdatedAt || waitEstimate?.calculatedAt || null,
        notifyWhenNear: preferenceResult.rows[0]?.notify_queue || false,
      });
    } catch (error) {
      console.error("Patient queue error:", error.message);
      return res.status(500).json({ message: "Unable to load the live queue." });
    }
  });

  router.post("/queue/check-in", async (req, res) => {
    const userId = userIdFor(req);
    const appointmentId = Number.parseInt(req.body?.appointmentId, 10);
    if (!Number.isInteger(appointmentId)) {
      return res.status(400).json({ message: "A valid appointment is required for check-in." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_portal_queue'))");

      const appointment = await staffCheckIn.findAppointmentForCheckIn(client, { appointmentId });
      if (!appointment || String(appointment.user_id) !== String(userId)) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "A confirmed appointment was not found." });
      }
      if (!appointment.branch_id) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "This appointment has no clinic branch on file. Please check in at the staffed desk.",
        });
      }

      const checkIn = await staffCheckIn.performStaffCheckIn(client, {
        appointment,
        staff: null,
        notifyClinicStaff,
        notifyClinicDentists,
        checkInMethod: "portal",
        branchId: appointment.branch_id,
        patientId: userId,
      });

      await client.query("COMMIT");
      transactionOpen = false;

      if (!checkIn.alreadyCheckedIn && clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId,
            queueEntry: checkIn.queueEntry,
            actorRole: "patient",
            actorId: userId,
          })
          .catch((smsError) => console.warn("Patient check-in SMS failed:", smsError.message));
      }

      return res.status(checkIn.alreadyCheckedIn ? 200 : 201).json({
        message: checkIn.alreadyCheckedIn
          ? "You are already checked in."
          : "Check-in successful.",
        alreadyCheckedIn: checkIn.alreadyCheckedIn,
        queueEntry: {
          id: checkIn.queueEntry.id,
          token: checkIn.queueEntry.token,
          queueNumber: checkIn.queueEntry.token,
          position: checkIn.queueEntry.position,
          status: checkIn.queueEntry.status,
          estimated_wait_minutes: checkIn.queueEntry.estimated_wait_minutes,
          checkInMethod: checkIn.queueEntry.check_in_method || "portal",
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Queue check-in error:", error.message);
      return res.status(error.status || 500).json({
        message: error.status ? error.message : "Unable to check in to the queue.",
      });
    } finally {
      client.release();
    }
  });

  router.patch("/queue/notifications", async (req, res) => {
    const notifyWhenNear = Boolean(req.body?.notifyWhenNear);
    try {
      const result = await db.query(
        `INSERT INTO patient_portal_preferences (user_id, notify_queue)
         VALUES ($1, $2)
         ON CONFLICT (user_id)
         DO UPDATE SET notify_queue = EXCLUDED.notify_queue, updated_at = CURRENT_TIMESTAMP
         RETURNING notify_queue`,
        [userIdFor(req), notifyWhenNear]
      );
      return res.json({ notifyWhenNear: result.rows[0].notify_queue });
    } catch (error) {
      console.error("Queue preference error:", error.message);
      return res.status(500).json({ message: "Unable to update queue notification preferences." });
    }
  });

  router.get("/records", async (req, res) => {
    const userId = userIdFor(req);
    const params = [userId];
    const clauses = ["user_id = $1"];
    const search = stringValue(req.query.search, 100);
    const treatment = stringValue(req.query.treatment, 120);
    const from = stringValue(req.query.from, 10);
    const to = stringValue(req.query.to, 10);

    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(treatment ILIKE $${params.length} OR dentist_name ILIKE $${params.length})`);
    }
    if (treatment) {
      params.push(treatment);
      clauses.push(`treatment = $${params.length}`);
    }
    if (isIsoDate(from)) {
      params.push(from);
      clauses.push(`treatment_date >= $${params.length}`);
    }
    if (isIsoDate(to)) {
      params.push(to);
      clauses.push(`treatment_date <= $${params.length}`);
    }

    try {
      // Attach any matching clinical charts created by dentist/staff.
      try {
        const profile = await db.query(
          `SELECT email, phone, first_name, last_name
           FROM users
           WHERE id::text = $1
           LIMIT 1`,
          [userId]
        );
        if (profile.rows[0]) {
          await linkClinicalRecordsToUser(db, {
            id: userId,
            email: profile.rows[0].email,
            phone: profile.rows[0].phone,
          });
        }
      } catch (linkError) {
        if (linkError?.code !== "42P01") {
          console.warn("Clinical record link skipped:", linkError.message);
        }
      }

      const [recordsResult, documentsResult, summaryResult, clinicalResult, appointmentResult] =
        await Promise.all([
        db.query(
          `SELECT *
           FROM patient_portal_treatment_records
           WHERE ${clauses.join(" AND ")}
           ORDER BY treatment_date DESC, id DESC`,
          params
        ),
        db.query(
          `SELECT id, record_id, document_type, original_name, mime_type, byte_size, created_at
           FROM patient_portal_documents
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [userId]
        ),
        db.query(
          `SELECT
             COUNT(*) AS total_visits,
             COUNT(*) FILTER (WHERE status = 'completed') AS completed_treatments,
             COUNT(*) FILTER (WHERE status IN ('planned', 'in_progress')) AS active_treatment_plans
           FROM patient_portal_treatment_records
           WHERE user_id = $1`,
          [userId]
        ),
        db.query(
          `SELECT
             treatment.id,
             treatment.treatment,
             treatment.dentist_name,
             treatment.clinic_location,
             treatment.coverage_status,
             treatment.status,
             treatment.treatment_date,
             treatment.notes
           FROM clinic_patient_treatments AS treatment
           INNER JOIN clinic_patient_records AS record
             ON record.id = treatment.clinical_record_id
           WHERE record.linked_user_id = $1
             AND COALESCE(record.is_archived, FALSE) = FALSE
           ORDER BY treatment.treatment_date DESC, treatment.id DESC`,
          [userId]
        ).catch((error) => {
          if (error?.code === "42P01") {
            return { rows: [] };
          }
          throw error;
        }),
        db.query(
          `SELECT
             id, service_name, dentist_name, clinic_location, coverage_type,
             appointment_date, appointment_time, status, notes
           FROM patient_portal_appointments
           WHERE user_id = $1
             AND status = 'completed'
           ORDER BY appointment_date DESC, appointment_time DESC`,
          [userId]
        ),
      ]);

      const documents = documentsResult.rows.map((document) => ({
        id: document.id,
        recordId: document.record_id,
        type: document.document_type,
        name: document.original_name,
        mimeType: document.mime_type,
        size: Number(document.byte_size),
        createdAt: document.created_at,
      }));
      const summary = summaryResult.rows[0];
      const portalRecords = recordsResult.rows.map((record) => ({
        id: record.id,
        date: record.treatment_date,
        treatment: record.treatment,
        dentist: record.dentist_name,
        clinic: record.clinic_location,
        coverage: record.coverage_status,
        status: record.status,
        notes: record.notes,
        source: "portal",
        documents: documents.filter((document) => String(document.recordId) === String(record.id)),
      }));
      const clinicalRows = clinicalResult.rows;
      const clinicalRecords = clinicalRows
        .filter((record) => String(record.status || "").toLowerCase() === "completed")
        .map((record) => ({
          id: `clinical-${record.id}`,
          date: record.treatment_date,
          treatment: record.treatment,
          dentist: record.dentist_name,
          clinic: record.clinic_location,
          coverage: record.coverage_status,
          status: record.status,
          notes: record.notes,
          source: "clinical",
          documents: [],
        }));
      const appointmentRecords = appointmentResult.rows.map((appointment) => ({
        id: `appointment-${appointment.id}`,
        date: appointment.appointment_date,
        treatment: appointment.service_name,
        dentist: appointment.dentist_name,
        clinic: appointment.clinic_location || "Amethyst Dental",
        coverage: appointment.coverage_type || null,
        status: "completed",
        notes: appointment.notes || "",
        source: "appointment",
        appointmentId: appointment.id,
        appointmentTime: appointment.appointment_time,
        documents: [],
      }));

      const records = [...portalRecords, ...clinicalRecords, ...appointmentRecords].sort(
        (left, right) => {
          const leftDate = String(left.date || "");
          const rightDate = String(right.date || "");
          return rightDate.localeCompare(leftDate);
        }
      );

      const clinicalCompleted = clinicalRecords.length;
      const clinicalActive = clinicalRows.filter((record) =>
        ["planned", "in_progress"].includes(String(record.status || "").toLowerCase())
      ).length;

      return res.json({
        summary: {
          totalVisits:
            resultCount(summary, "total_visits") + clinicalRecords.length + appointmentRecords.length,
          completedTreatments:
            resultCount(summary, "completed_treatments") +
            clinicalCompleted +
            appointmentRecords.length,
          xRaysAvailable: documents.filter((document) => document.type === "xray").length,
          activeTreatmentPlans: resultCount(summary, "active_treatment_plans") + clinicalActive,
        },
        records,
        documents: documents.filter((document) => !document.recordId),
      });
    } catch (error) {
      console.error("Treatment records error:", error.message);
      return res.status(500).json({ message: "Unable to load treatment records." });
    }
  });

  router.get("/records/:recordId/documents/:documentId/download", async (req, res) => {
    try {
      const result = await db.query(
        `SELECT original_name, stored_name
         FROM patient_portal_documents
         WHERE id = $1
           AND record_id = $2
           AND user_id = $3`,
        [req.params.documentId, req.params.recordId, userIdFor(req)]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Document not found." });
      }

      const document = result.rows[0];
      const resolved = await resolveStoredDocument(db, {
        uploadDirectory,
        storedName: document.stored_name,
      });
      if (!resolved) {
        return res.status(404).json({ message: "File missing, please re-upload.", code: "FILE_MISSING" });
      }
      if (resolved.filePath) return res.download(resolved.filePath, document.original_name);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${String(document.original_name || "document").replace(/[\r\n"]/g, "")}"`);
      return res.send(resolved.buffer);
    } catch (error) {
      console.error("Document download error:", error.message);
      return res.status(500).json({ message: "Unable to download document." });
    }
  });

  router.get("/documents/:documentId/download", async (req, res) => {
    try {
      const result = await db.query(
        `SELECT original_name, stored_name
         FROM patient_portal_documents
         WHERE id = $1
           AND user_id = $2`,
        [req.params.documentId, userIdFor(req)]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Document not found." });
      }

      const document = result.rows[0];
      const resolved = await resolveStoredDocument(db, {
        uploadDirectory,
        storedName: document.stored_name,
      });
      if (!resolved) {
        return res.status(404).json({ message: "File missing, please re-upload.", code: "FILE_MISSING" });
      }
      if (resolved.filePath) return res.download(resolved.filePath, document.original_name);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${String(document.original_name || "document").replace(/[\r\n"]/g, "")}"`);
      return res.send(resolved.buffer);
    } catch (error) {
      console.error("Patient document download error:", error.message);
      return res.status(500).json({ message: "Unable to download document." });
    }
  });

  function rememberPatientUpload(file) {
    if (!file?.path || !file?.filename) return;
    rememberFromFile(db, {
      relativePath: `uploads/patient-portal/${file.filename}`,
      filePath: file.path,
    }).catch(() => {});
  }

  router.post("/uploads/hmo-authorization", upload.single("file"), async (req, res) => {
    try {
      medicalDocuments.validateMedicalUpload(req.file);
    } catch (validationError) {
      if (req.file?.path) fs.unlink(req.file.path, () => {});
      return res.status(validationError.status || 400).json({ message: validationError.message });
    }

    try {
      const documentId = crypto.randomUUID();
      await db.query(
        `INSERT INTO patient_portal_documents (
           id, user_id, document_type, original_name, stored_name, mime_type, byte_size
         ) VALUES ($1, $2, 'hmo_authorization', $3, $4, $5, $6)`,
        [
          documentId,
          userIdFor(req),
          req.file.originalname,
          req.file.filename,
          req.file.mimetype,
          req.file.size,
        ]
      );
      await notifyClinicStaff({
        type: "document",
        title: "Document submission alert",
        body: `A patient submitted ${req.file.originalname} for staff review.`,
        entityType: "document",
        entityId: documentId,
      });
      rememberPatientUpload(req.file);
      return res.status(201).json({
        document: {
          id: documentId,
          name: req.file.originalname,
          size: req.file.size,
        },
      });
    } catch (error) {
      fs.unlink(req.file.path, () => {});
      console.error("HMO upload error:", error.message);
      return res.status(500).json({ message: "Unable to save the authorization document." });
    }
  });

  router.post("/consents/document-upload", async (req, res) => {
    if (req.body?.accepted !== true && String(req.body?.accepted || "").toLowerCase() !== "true") {
      return res.status(400).json({
        message: "Check the authorization box to continue, or book without uploading documents.",
      });
    }
    try {
      const consent = await documentUploadConsent.recordAcceptedConsent(db, {
        patientId: userIdFor(req),
        actor: {
          actorId: userIdFor(req),
          actorName: req.user?.fullName || req.user?.name || "Patient",
          actorRole: "patient",
        },
      });
      return res.status(201).json({
        consent,
        message: "Document-upload authorization recorded. You may attach an optional supporting file.",
      });
    } catch (error) {
      if (error?.code === "42P01") {
        return res.status(503).json({
          message: "Document-upload consent is not available yet. Ask the clinic to apply the latest migrations.",
        });
      }
      console.error("Document-upload consent error:", error.message);
      return res.status(500).json({ message: "Unable to record document-upload authorization." });
    }
  });

  router.post("/uploads/medical-document", medicalUpload.single("file"), async (req, res) => {
    const consentId = req.body?.consentId || req.body?.documentUploadConsentId || req.get("x-document-upload-consent-id");
    try {
      await documentUploadConsent.requireAcceptedConsent(db, {
        patientId: userIdFor(req),
        consentId,
      });
    } catch (consentError) {
      if (req.file?.path) fs.unlink(req.file.path, () => {});
      return res.status(consentError.status || 403).json({ message: consentError.message });
    }

    try {
      medicalDocuments.validateMedicalUpload(req.file);
    } catch (validationError) {
      if (req.file?.path) fs.unlink(req.file.path, () => {});
      return res.status(validationError.status || 400).json({ message: validationError.message });
    }

    const documentType = medicalDocuments.resolveDocumentType(
      req.body?.category || req.body?.documentType || req.body?.document_type
    );
    if (!documentType) {
      if (req.file?.path) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        message: "Select a document type before uploading.",
      });
    }

    const description = medicalDocuments.sanitizeDocumentDescription(
      req.body?.description || req.body?.documentDescription,
      documentType.label
    );

    const documentId = crypto.randomUUID();
    const userId = userIdFor(req);
    const values = [
      documentId,
      userId,
      medicalDocuments.DOCUMENT_TYPE,
      req.file.originalname,
      req.file.filename,
      req.file.mimetype,
      req.file.size,
      description,
      "uploaded",
    ];

    try {
      try {
        await db.query(
          `INSERT INTO patient_portal_documents (
             id, user_id, document_type, original_name, stored_name, mime_type, byte_size,
             category, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          values
        );
      } catch (schemaError) {
        if (schemaError.code !== "42703") throw schemaError;
        await db.query(
          `INSERT INTO patient_portal_documents (
             id, user_id, document_type, original_name, stored_name, mime_type, byte_size
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          values.slice(0, 7)
        );
      }

      await notifyClinicDentists({
        type: "document",
        title: "Dental document uploaded",
        body: "A patient uploaded a supporting dental document for dentist review. This does not automatically clear the patient for treatment.",
        entityType: "document",
        entityId: documentId,
      });
      rememberPatientUpload(req.file);
      try {
        await documentUploadConsent.attachDocumentToConsent(db, {
          patientId: userId,
          consentId,
          documentId,
        });
      } catch (consentAttachError) {
        if (consentAttachError?.code !== "42P01" && consentAttachError?.code !== "42703") {
          console.warn("Unable to attach document id to consent:", consentAttachError.message);
        }
      }

      return res.status(201).json({
        message: "Dental document saved for your dentist to review.",
        document: {
          id: documentId,
          name: description,
          filename: req.file.originalname,
          mimeType: req.file.mimetype,
          size: req.file.size,
          category: description,
          documentType: documentType.id,
          status: "uploaded",
        },
      });
    } catch (error) {
      fs.unlink(req.file.path, () => {});
      console.error("Medical document upload error:", error.message);
      return res.status(500).json({ message: "Unable to save the medical document." });
    }
  });

  router.delete("/uploads/medical-document/:documentId", async (req, res) => {
    try {
      let result;
      try {
        result = await db.query(
          `SELECT original_name, stored_name, appointment_id
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, userIdFor(req), medicalDocuments.DOCUMENT_TYPE]
        );
      } catch (schemaError) {
        if (schemaError.code !== "42703") throw schemaError;
        result = await db.query(
          `SELECT original_name, stored_name
           FROM patient_portal_documents
           WHERE id = $1
             AND user_id = $2
             AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, userIdFor(req), medicalDocuments.DOCUMENT_TYPE]
        );
      }
      if (!result.rows.length) {
        return res.status(404).json({ message: "Document not found." });
      }
      if (result.rows[0].appointment_id) {
        return res.status(409).json({
          message: "This document is already linked to an appointment and cannot be removed here.",
        });
      }
      await db.query(
        `DELETE FROM patient_portal_documents
         WHERE id = $1 AND user_id = $2 AND document_type = $3`,
        [req.params.documentId, userIdFor(req), medicalDocuments.DOCUMENT_TYPE]
      );
      const filePath = medicalDocuments.resolveStoredPath(uploadDirectory, result.rows[0].stored_name);
      if (filePath && fs.existsSync(filePath)) {
        fs.unlink(filePath, () => {});
      }
      return res.json({ message: "Medical document removed." });
    } catch (error) {
      console.error("Medical document delete error:", error.message);
      return res.status(500).json({ message: "Unable to remove the medical document." });
    }
  });

  router.get("/assistant/conversations", async (req, res) => {
    try {
      const conversations = await patientAiConversations.listConversations(db, userIdFor(req));
      return res.json({ conversations });
    } catch (error) {
      console.error("Patient assistant conversations error:", error.message);
      return res.status(500).json({ message: "Unable to load chat history." });
    }
  });

  router.get("/assistant/conversations/:id", async (req, res) => {
    try {
      const conversation = await patientAiConversations.getOwnedConversation(
        db,
        userIdFor(req),
        req.params.id
      );
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found." });
      }
      const messages = await patientAiConversations.listMessages(db, conversation.id);
      return res.json({
        conversation: patientAiConversations.mapConversation(conversation),
        messages,
      });
    } catch (error) {
      console.error("Patient assistant conversation error:", error.message);
      return res.status(500).json({ message: "Unable to open that conversation." });
    }
  });

  router.get("/assistant/conversations/:id/messages", async (req, res) => {
    try {
      const conversation = await patientAiConversations.getOwnedConversation(
        db,
        userIdFor(req),
        req.params.id
      );
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found." });
      }
      const messages = await patientAiConversations.listMessages(db, conversation.id);
      return res.json({ messages });
    } catch (error) {
      console.error("Patient assistant messages error:", error.message);
      return res.status(500).json({ message: "Unable to load messages." });
    }
  });

  router.get("/assistant/status", async (req, res) => {
    try {
      const settings = await loadAiSettings(db);
      const available = isChatbotEnabled(settings);
      const lang = detectLanguage(req.query?.lang || "");
      return res.json({
        available,
        message: available ? null : chatbotUnavailableMessage(lang),
      });
    } catch (error) {
      console.error("Patient assistant status error:", error.message);
      return res.status(500).json({ message: "Unable to load assistant status." });
    }
  });

  router.post("/assistant/chat", upload.single("image"), async (req, res) => {
    const userId = userIdFor(req);
    const question =
      stringValue(req.body?.question || req.body?.message, 2000) ||
      (req.file ? "Please review this dental image." : null);
    const requestedConversationId = stringValue(req.body?.conversationId, 80);

    if (!question && !req.file) {
      return res.status(400).json({
        message: "Provide a question or attach a dental photo/X-ray with the + button.",
      });
    }

    try {
      const settings = await loadAiSettings(db);
      const lang = detectLanguage(question || "");
      if (!isChatbotEnabled(settings)) {
        return res.status(503).json({
          message: chatbotUnavailableMessage(lang),
          available: false,
        });
      }

      if (!consumeAssistantRateLimit(userId).allowed) {
        return res.status(429).json({
          message:
            lang === "tl"
              ? "Masyadong maraming tanong sa AI Assistant. Sandali lang, tapos subukan ulit."
              : "Too many AI Assistant questions. Please wait a moment and try again.",
        });
      }

      let ownedConversation = null;
      if (requestedConversationId && (await patientAiConversations.historyEnabled(db))) {
        ownedConversation = await patientAiConversations.getOwnedConversation(
          db,
          userId,
          requestedConversationId
        );
        if (!ownedConversation) {
          return res.status(404).json({ message: "Conversation not found." });
        }
      }

      const priorMessages = ownedConversation
        ? await patientAiConversations.listMessages(db, ownedConversation.id)
        : [];

      const clinic = await loadClinicKnowledge(db);
      const patientContext = await loadAuthorizedPatientContext(db, userId, {
        includeWait: isAiFeatureEnabled(settings, "waitingTimePrediction"),
      });
      let approvedCatalog = resolveCatalog(null);
      try {
        approvedCatalog = await loadApprovedClinicCatalog(db);
      } catch {
        approvedCatalog = resolveCatalog(null);
      }
      const assistantOptions = {
        services: SERVICES.filter(isPublicBookableService),
        dentists: DENTISTS,
        clinic,
        knowledgeMode: settings.chatbotKnowledgeMode,
        diagnosticsSensitivity: settings.diagnosticsSensitivity,
        patientContext,
        conversationHistoryBlock: patientAiConversations.formatConversationHistoryBlock(priorMessages),
        priorImage: patientAiConversations.priorImageContext(priorMessages),
        db,
        usageUserId: userId,
        usageUserRole: "patient",
        approvedServices: approvedCatalog.chatbotServices,
        approvedFactsEn: approvedCatalog.factsEn,
        approvedFactsTl: approvedCatalog.factsTl,
      };

      async function persistAndRespond(payload) {
        const saved = await patientAiConversations.persistSuccessfulTurn(db, {
          userId,
          conversationId: ownedConversation?.id || requestedConversationId || null,
          userContent: question,
          assistantContent: payload.answer,
          source: payload.source || payload.model || null,
          analysis: payload.analysis || null,
          attachmentName: payload.attachmentName || req.file?.originalname || null,
          attachmentDocumentId: payload.attachmentDocumentId || payload.analysis?.documentId || null,
        });
        return res.json({
          ...payload,
          conversationId: saved.conversation?.id || ownedConversation?.id || null,
        });
      }

      if (!req.file && looksLikeImageFollowUp(normalizeQuestion(question)) && assistantOptions.priorImage?.documentId) {
        const owned = await readOwnedPatientImage(
          db,
          uploadDirectory,
          userId,
          assistantOptions.priorImage.documentId
        );
        if (!owned.ok) {
          const unavailable =
            owned.reason === "forbidden"
              ? "That image is not available on this account, so I cannot examine it."
              : "The earlier image is still listed on this conversation, but the file could not be read. I did not examine it.";
          return persistAndRespond({
            answer: `${unavailable} ${IMAGE_ANALYSIS_DISCLAIMER}`,
            source: "image-follow-up",
            model: "none",
            analysis: null,
          });
        }
        const diagnosticsEnabled =
          isAiFeatureEnabled(settings, "predictiveDiagnostics") &&
          settings.chatbotKnowledgeMode !== "restricted";
        const analysis = diagnosticsEnabled
          ? await analyzeDentalImageBuffer({
              buffer: owned.buffer,
              mimeType: owned.mimeType,
              question,
              diagnosticsSensitivity: settings.diagnosticsSensitivity,
              db,
              usageUserId: userId,
              usageUserRole: "patient",
            })
          : {
              status: "unavailable",
              summary:
                "Your dental image is still attached, but preliminary image analysis is turned off in clinic AI settings. I did not examine it again.",
              model: "disabled",
              disclaimer: IMAGE_ANALYSIS_DISCLAIMER,
            };
        return persistAndRespond({
          answer: analysis.summary || "I could not examine the attached image again.",
          source: analysis.model || "image-analysis",
          model: analysis.model || "none",
          attachmentName: owned.originalName || null,
          attachmentDocumentId: assistantOptions.priorImage.documentId,
          analysis: {
            status: analysis.status,
            documentId: assistantOptions.priorImage.documentId,
            possibleToothNumber: analysis.possibleToothNumber || null,
            possibleSurface: analysis.possibleSurface || null,
            disclaimer: analysis.disclaimer || IMAGE_ANALYSIS_DISCLAIMER,
          },
        });
      }

      if (!req.file) {
        const response = await answerWithOptionalGemini(question, assistantOptions);
        return persistAndRespond({
          answer: response.answer,
          source: response.source,
          model: response.model,
          analysis: null,
        });
      }

      const documentId = crypto.randomUUID();
      await db.query(
        `INSERT INTO patient_portal_documents (
           id, user_id, document_type, original_name, stored_name, mime_type, byte_size
         ) VALUES ($1, $2, 'xray', $3, $4, $5, $6)`,
        [
          documentId,
          userId,
          req.file.originalname,
          req.file.filename,
          req.file.mimetype,
          req.file.size,
        ]
      );

      const fileBuffer = fs.readFileSync(req.file.path);
      const diagnosticsEnabled =
        isAiFeatureEnabled(settings, "predictiveDiagnostics") &&
        settings.chatbotKnowledgeMode !== "restricted";
      const analysis = diagnosticsEnabled
        ? await analyzeDentalImageBuffer({
            buffer: fileBuffer,
            mimeType: req.file.mimetype,
            fileName: req.file.originalname,
            question,
            diagnosticsSensitivity: settings.diagnosticsSensitivity,
            db,
            usageUserId: userId,
            usageUserRole: "patient",
          })
        : {
            status: "unavailable",
            summary:
              "Your dental image was saved for your care team. Preliminary image analysis is turned off in clinic AI settings.",
            findings: null,
            confidence: null,
            possibleToothNumber: null,
            possibleSurface: null,
            disclaimer: IMAGE_ANALYSIS_DISCLAIMER,
            model: "disabled",
          };

      try {
        await db.query(
          `INSERT INTO patient_xray_analyses (
             document_id, user_id, status, summary, findings_json, confidence, disclaimer
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
          [
            documentId,
            userId,
            analysis.status || "unavailable",
            analysis.summary || null,
            JSON.stringify(analysis.findings || {}),
            analysis.confidence,
            analysis.disclaimer || IMAGE_ANALYSIS_DISCLAIMER,
          ]
        );
      } catch (analysisStoreError) {
        if (analysisStoreError?.code !== "42P01") {
          console.warn("Unable to store x-ray analysis row:", analysisStoreError.message);
        }
      }

      await notifyClinicStaff({
        type: "document",
        title: "AI Assistant image upload",
        body: `A patient shared a dental image in AI Assistant: ${req.file.originalname}.`,
        entityType: "document",
        entityId: documentId,
      });

      const answerParts = [
        analysis.summary ||
          "Your dental image was saved for your care team. Preliminary automated analysis is unavailable.",
      ];
      if (analysis.possibleToothNumber) {
        answerParts.unshift(
          `Possible finding: tooth ${analysis.possibleToothNumber}${
            analysis.possibleSurface ? `, likely ${analysis.possibleSurface} surface` : ""
          }.`
        );
      }
      if (!String(analysis.summary || "").includes("preliminary")) {
        answerParts.push(IMAGE_ANALYSIS_DISCLAIMER);
      }

      return persistAndRespond({
        answer: answerParts.filter(Boolean).join("\n\n"),
        source: analysis.model || "image-analysis",
        model: analysis.model || "none",
        analysis: {
          status: analysis.status,
          documentId,
          fileName: req.file.originalname,
          possibleToothNumber: analysis.possibleToothNumber,
          possibleSurface: analysis.possibleSurface,
          disclaimer: analysis.disclaimer || IMAGE_ANALYSIS_DISCLAIMER,
        },
      });
    } catch (error) {
      if (req.file?.path) {
        fs.unlink(req.file.path, () => {});
      }
      console.error("Clinic assistant error:", error.message);
      return res.status(500).json({ message: "Unable to answer right now." });
    }
  });

  router.post("/uploads/xray", upload.single("xray"), async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: "Choose a PDF, JPG, or PNG x-ray file." });
    }

    try {
      const documentId = crypto.randomUUID();
      await db.query(
        `INSERT INTO patient_portal_documents (
           id, user_id, document_type, original_name, stored_name, mime_type, byte_size
         ) VALUES ($1, $2, 'xray', $3, $4, $5, $6)`,
        [
          documentId,
          userIdFor(req),
          req.file.originalname,
          req.file.filename,
          req.file.mimetype,
          req.file.size,
        ]
      );
      await notifyClinicStaff({
        type: "document",
        title: "X-ray upload",
        body: `A patient uploaded an x-ray: ${req.file.originalname}.`,
        entityType: "document",
        entityId: documentId,
      });
      rememberPatientUpload(req.file);
      return res.status(201).json({
        document: {
          id: documentId,
          name: req.file.originalname,
          size: req.file.size,
          documentType: "xray",
        },
      });
    } catch (error) {
      fs.unlink(req.file.path, () => {});
      console.error("X-ray upload error:", error.message);
      return res.status(500).json({ message: "Unable to save the x-ray document." });
    }
  });

  router.get("/xrays", async (req, res) => {
    const userId = userIdFor(req);
    try {
      const [documentsResult, analysesResult] = await Promise.all([
        db.query(
          `SELECT id, original_name, mime_type, byte_size, created_at
           FROM patient_portal_documents
           WHERE user_id = $1
             AND document_type = 'xray'
           ORDER BY created_at DESC`,
          [userId]
        ),
        db.query(
          `SELECT id, document_id, status, summary, findings_json, confidence, disclaimer, created_at, updated_at
           FROM patient_xray_analyses
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [userId]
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

      return res.json({
        xrays: documentsResult.rows.map((document) => {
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
                  confidence: analysis.confidence != null ? Number(analysis.confidence) : null,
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
      console.error("Patient x-rays error:", error.message);
      return res.status(500).json({ message: "Unable to load x-ray documents." });
    }
  });

  router.get("/dependents", async (req, res) => {
    const guardianUserId = principalUserIdFor(req);
    try {
      const dependents = await accountDependents.listForGuardian(db, guardianUserId);
      return res.json({ dependents });
    } catch (error) {
      if (error?.code === "42P01") {
        return res.json({ dependents: [] });
      }
      if (error?.code === "42703") {
        return res.json({ dependents: [] });
      }
      console.error("Patient dependents list error:", error.message);
      return res.status(500).json({ message: "Unable to load dependents." });
    }
  });

  router.get("/dependents/:id", async (req, res) => {
    const linkId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(linkId) || linkId <= 0) {
      return res.status(400).json({ message: "A valid dependent ID is required." });
    }
    try {
      const dependent = await accountDependents.getForGuardian(db, principalUserIdFor(req), linkId);
      if (!dependent) {
        return res.status(404).json({ message: "Dependent was not found." });
      }
      return res.json({ dependent });
    } catch (error) {
      if (error?.code === "42P01" || error?.code === "42703") {
        return res.status(503).json({
          message: "Dependent registration is not available. Run npm run migrate:account-dependents.",
        });
      }
      console.error("Patient dependent detail error:", error.message);
      return res.status(500).json({ message: "Unable to load the dependent." });
    }
  });

  router.post("/dependents", async (req, res) => {
    if (rejectIfActingAs(req, res, "add family dependents")) {
      return;
    }
    try {
      const dependent = await accountDependents.submitDependent(db, principalUserIdFor(req), req.body, {
        notifyAdmin,
      });
      return res.status(201).json({
        message: "Your dependent registration is awaiting Admin approval.",
        dependent,
      });
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error?.code === "42P01" || error?.code === "42703") {
        return res.status(503).json({
          message: "Dependent registration is not available. Run npm run migrate:account-dependents.",
        });
      }
      console.error("Patient dependent create error:", error.message);
      return res.status(500).json({ message: "Unable to submit the dependent for approval." });
    }
  });

  router.delete("/dependents/:id", async (req, res) => {
    if (rejectIfActingAs(req, res, "delete family dependents")) {
      return;
    }
    const linkId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(linkId) || linkId <= 0) {
      return res.status(400).json({ message: "A valid dependent ID is required." });
    }
    const confirmed = req.body?.confirmed === true || req.body?.confirm === true;

    try {
      const result = await accountDependents.removeDependent(db, principalUserIdFor(req), linkId, {
        confirmed,
      });
      return res.json({
        message: `${result.dependent.fullName} was removed from your family dependents.`,
        dependent: result.dependent,
        cancelledAppointments: result.cancelledAppointments,
      });
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error?.code === "42P01" || error?.code === "42703") {
        return res.status(503).json({
          message: "Dependent registration is not available. Run npm run migrate:account-dependents.",
        });
      }
      console.error("Patient dependent delete error:", error.message);
      return res.status(500).json({ message: "Unable to delete the dependent." });
    }
  });

  router.get("/profile", async (req, res) => {
    const userId = userIdFor(req);
    try {
      let userResult;
      try {
        userResult = await db.query(
          `SELECT id, first_name, last_name, email, phone, is_verified, created_at,
                  patient_id, patient_category
           FROM users
           WHERE id = $1`,
          [userId]
        );
      } catch (columnError) {
        if (columnError?.code !== "42703") throw columnError;
        userResult = await db.query(
          `SELECT id, first_name, last_name, email, phone, is_verified, created_at
           FROM users
           WHERE id = $1`,
          [userId]
        );
      }
      const [profileResult, preferenceResult] = await Promise.all([
        db.query("SELECT * FROM patient_portal_profiles WHERE user_id = $1", [userId]),
        db.query("SELECT * FROM patient_portal_preferences WHERE user_id = $1", [userId]),
      ]);
      if (userResult.rows.length === 0) {
        return res.status(404).json({ message: "Patient account not found." });
      }

      const user = userResult.rows[0];
      const profileRow = serializePortalProfile(profileResult.rows[0] || {});
      return res.json({
        profile: {
          id: user.id,
          patientId: user.patient_id || null,
          patientCategory: user.patient_category || profileRow.patient_category || "regular",
          firstName: user.first_name || "",
          lastName: user.last_name || "",
          fullName: `${user.first_name || ""} ${user.last_name || ""}`.trim(),
          email: user.email || "",
          phone: user.phone || "",
          memberSince: user.created_at || null,
          verified: user.is_verified,
          ...profileRow,
          patient_category: user.patient_category || profileRow.patient_category || "regular",
        },
        preferences: {
          theme: preferenceResult.rows[0]?.theme || "light",
          notifyQueue: preferenceResult.rows[0]?.notify_queue || false,
          notifySms: preferenceResult.rows[0]?.notify_sms ?? true,
          notifyAppointmentSms: preferenceResult.rows[0]?.notify_appointment_sms ?? true,
          notifyQueueSms: preferenceResult.rows[0]?.notify_queue_sms ?? true,
          notifyCleaningSms: preferenceResult.rows[0]?.notify_cleaning_sms ?? true,
          twoFactorEnabled: preferenceResult.rows[0]?.two_factor_enabled || false,
        },
      });
    } catch (error) {
      console.error("Patient profile error:", error.message);
      return res.status(500).json({ message: "Unable to load your profile." });
    }
  });

  router.put("/profile", async (req, res) => {
    const userId = userIdFor(req);
    const body = req.body || {};
    const firstName = stringValue(body.firstName, 80);
    const lastName = stringValue(body.lastName, 80);
    const email = stringValue(body.email, 254)?.toLowerCase();
    const phone = stringValue(body.phone, 40);

    if (!firstName || !lastName || !email || !phone) {
      return res.status(400).json({ message: "Name, email address, and mobile number are required." });
    }

    try {
      await db.query(
        `UPDATE users
         SET first_name = $1, last_name = $2, email = $3, phone = $4
         WHERE id = $5`,
        [firstName, lastName, email, phone, userId]
      );

      // Category may be updated for records, but Patient ID remains stable once issued.
      if (body.patientCategory || body.category) {
        const patientIds = require("../services/patientIds");
        const category = patientIds.normalizeCategory(body.patientCategory || body.category);
        try {
          await db.query(
            `UPDATE users SET patient_category = $1 WHERE id = $2`,
            [category, userId]
          );
        } catch (categoryError) {
          if (categoryError?.code !== "42703") throw categoryError;
        }
      }

      const dateOfBirth = isIsoDate(body.dateOfBirth) ? body.dateOfBirth : null;
      const previousProfile = await db
        .query(`SELECT * FROM patient_portal_profiles WHERE user_id = $1 LIMIT 1`, [userId])
        .then((result) => result.rows[0] || {});
      let coverageSync = {
        hmoStatus: body.hmoProvider ? "pending_verification" : "not_enrolled",
        hmoVerifiedAt: null,
        hmoVerifiedBy: null,
        hmoVerificationBranchId: null,
      };
      try {
        coverageSync = await hmoVerification.syncProfileCoverage(db, {
          userId,
          previous: previousProfile,
          hmoProvider: stringValue(body.hmoProvider, 120),
          hmoMemberNumber: stringValue(body.hmoMemberNumber, 120),
          verificationBranchId: body.hmoVerificationBranchId || body.verificationBranchId,
        });
      } catch (coverageError) {
        if (coverageError?.status) {
          return res.status(coverageError.status).json({ message: coverageError.message });
        }
        if (coverageError?.code !== "42P01" && coverageError?.code !== "42703") {
          throw coverageError;
        }
      }
      const profileValues = [
        userId,
        dateOfBirth,
        patientData.normalizeSex(body.gender) || null,
        stringValue(body.address, 500),
        stringValue(body.emergencyContactName, 120),
        stringValue(body.emergencyContactRelationship, 80),
        stringValue(body.emergencyContactPhone, 40),
        stringValue(body.allergies, 1200),
        stringValue(body.existingConditions, 1200),
        stringValue(body.currentMedications, 1200),
        stringValue(body.dentalConcerns, 1200),
        stringValue(body.hmoProvider, 120),
        stringValue(body.hmoMemberNumber, 120),
        coverageSync.hmoStatus,
      ];

      let result;
      try {
        // Keep birth_date in sync with date_of_birth for family/age eligibility checks.
        result = await db.query(
          `INSERT INTO patient_portal_profiles (
             user_id, date_of_birth, birth_date, gender, address, emergency_contact_name,
             emergency_contact_relationship, emergency_contact_phone, allergies,
             existing_conditions, current_medications, dental_concerns, hmo_provider,
             hmo_member_number, hmo_status
           ) VALUES (
             $1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             $14
           )
           ON CONFLICT (user_id) DO UPDATE SET
             date_of_birth = EXCLUDED.date_of_birth,
             birth_date = EXCLUDED.birth_date,
             gender = EXCLUDED.gender,
             address = EXCLUDED.address,
             emergency_contact_name = EXCLUDED.emergency_contact_name,
             emergency_contact_relationship = EXCLUDED.emergency_contact_relationship,
             emergency_contact_phone = EXCLUDED.emergency_contact_phone,
             allergies = EXCLUDED.allergies,
             existing_conditions = EXCLUDED.existing_conditions,
             current_medications = EXCLUDED.current_medications,
             dental_concerns = EXCLUDED.dental_concerns,
             hmo_provider = EXCLUDED.hmo_provider,
             hmo_member_number = EXCLUDED.hmo_member_number,
             hmo_status = EXCLUDED.hmo_status,
             updated_at = CURRENT_TIMESTAMP
           RETURNING *`,
          profileValues
        );
      } catch (columnError) {
        if (columnError?.code !== "42703") throw columnError;
        result = await db.query(
          `INSERT INTO patient_portal_profiles (
             user_id, date_of_birth, gender, address, emergency_contact_name,
             emergency_contact_relationship, emergency_contact_phone, allergies,
             existing_conditions, current_medications, dental_concerns, hmo_provider,
             hmo_member_number, hmo_status
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             $14
           )
           ON CONFLICT (user_id) DO UPDATE SET
             date_of_birth = EXCLUDED.date_of_birth,
             gender = EXCLUDED.gender,
             address = EXCLUDED.address,
             emergency_contact_name = EXCLUDED.emergency_contact_name,
             emergency_contact_relationship = EXCLUDED.emergency_contact_relationship,
             emergency_contact_phone = EXCLUDED.emergency_contact_phone,
             allergies = EXCLUDED.allergies,
             existing_conditions = EXCLUDED.existing_conditions,
             current_medications = EXCLUDED.current_medications,
             dental_concerns = EXCLUDED.dental_concerns,
             hmo_provider = EXCLUDED.hmo_provider,
             hmo_member_number = EXCLUDED.hmo_member_number,
             hmo_status = EXCLUDED.hmo_status,
             updated_at = CURRENT_TIMESTAMP
           RETURNING *`,
          profileValues
        );
      }

      try {
        await db.query(
          `UPDATE patient_portal_profiles
           SET hmo_status = $1,
               hmo_verified_at = $2,
               hmo_verified_by = $3,
               hmo_verification_branch_id = $4,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = $5`,
          [
            coverageSync.hmoStatus,
            coverageSync.hmoVerifiedAt,
            coverageSync.hmoVerifiedBy,
            coverageSync.hmoVerificationBranchId,
            userId,
          ]
        );
        const refreshed = await db.query(
          `SELECT * FROM patient_portal_profiles WHERE user_id = $1 LIMIT 1`,
          [userId]
        );
        if (refreshed.rows[0]) result = { rows: refreshed.rows };
      } catch (columnError) {
        if (columnError?.code !== "42703" && columnError?.code !== "42P01") throw columnError;
      }

      return res.json({
        message: "Your profile has been saved.",
        profile: serializePortalProfile(result.rows[0] || {}),
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({ message: "That email address or mobile number is already in use." });
      }
      console.error("Update patient profile error:", error.message);
      return res.status(500).json({ message: "Unable to save your profile." });
    }
  });

  router.put("/preferences", async (req, res) => {
    const theme = req.body?.theme === "dark" ? "dark" : "light";
    const notifyQueue = Boolean(req.body?.notifyQueue);
    const notifySms = req.body?.notifySms === undefined ? true : Boolean(req.body.notifySms);
    const notifyAppointmentSms =
      req.body?.notifyAppointmentSms === undefined ? true : Boolean(req.body.notifyAppointmentSms);
    const notifyQueueSms =
      req.body?.notifyQueueSms === undefined ? true : Boolean(req.body.notifyQueueSms);
    const notifyCleaningSms =
      req.body?.notifyCleaningSms === undefined ? true : Boolean(req.body.notifyCleaningSms);
    const twoFactorEnabled = Boolean(req.body?.twoFactorEnabled);

    try {
      const result = await db.query(
        `INSERT INTO patient_portal_preferences (
           user_id, theme, notify_queue, two_factor_enabled,
           notify_sms, notify_appointment_sms, notify_queue_sms, notify_cleaning_sms
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (user_id) DO UPDATE SET
           theme = EXCLUDED.theme,
           notify_queue = EXCLUDED.notify_queue,
           two_factor_enabled = EXCLUDED.two_factor_enabled,
           notify_sms = EXCLUDED.notify_sms,
           notify_appointment_sms = EXCLUDED.notify_appointment_sms,
           notify_queue_sms = EXCLUDED.notify_queue_sms,
           notify_cleaning_sms = EXCLUDED.notify_cleaning_sms,
           updated_at = CURRENT_TIMESTAMP
         RETURNING theme, notify_queue, two_factor_enabled,
                   notify_sms, notify_appointment_sms, notify_queue_sms, notify_cleaning_sms`,
        [
          userIdFor(req),
          theme,
          notifyQueue,
          twoFactorEnabled,
          notifySms,
          notifyAppointmentSms,
          notifyQueueSms,
          notifyCleaningSms,
        ]
      );
      const preference = result.rows[0];
      return res.json({
        preferences: {
          theme: preference.theme,
          notifyQueue: preference.notify_queue,
          notifySms: preference.notify_sms,
          notifyAppointmentSms: preference.notify_appointment_sms,
          notifyQueueSms: preference.notify_queue_sms,
          notifyCleaningSms: preference.notify_cleaning_sms,
          twoFactorEnabled: preference.two_factor_enabled,
        },
      });
    } catch (error) {
      if (error?.code === "42703") {
        // Migration not applied yet — keep legacy preference write working.
        try {
          const fallback = await db.query(
            `INSERT INTO patient_portal_preferences (
               user_id, theme, notify_queue, two_factor_enabled
             ) VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id) DO UPDATE SET
               theme = EXCLUDED.theme,
               notify_queue = EXCLUDED.notify_queue,
               two_factor_enabled = EXCLUDED.two_factor_enabled,
               updated_at = CURRENT_TIMESTAMP
             RETURNING theme, notify_queue, two_factor_enabled`,
            [userIdFor(req), theme, notifyQueue, twoFactorEnabled]
          );
          const preference = fallback.rows[0];
          return res.json({
            preferences: {
              theme: preference.theme,
              notifyQueue: preference.notify_queue,
              twoFactorEnabled: preference.two_factor_enabled,
            },
            message: "SMS preference columns are missing. Run npm run migrate:patient-sms.",
          });
        } catch (fallbackError) {
          console.error("Patient preferences fallback error:", fallbackError.message);
        }
      }
      console.error("Patient preferences error:", error.message);
      return res.status(500).json({ message: "Unable to update portal preferences." });
    }
  });

  router.get("/security", async (req, res) => {
    const userId = userIdFor(req);
    try {
      const [activityResult, preferenceResult, userResult] = await Promise.all([
        db.query(
          `SELECT event_type, ip_address, user_agent, created_at
           FROM patient_portal_login_activity
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 8`,
          [userId]
        ),
        db.query(
          "SELECT two_factor_enabled FROM patient_portal_preferences WHERE user_id = $1",
          [userId]
        ),
        db.query("SELECT is_verified FROM users WHERE id = $1", [userId]),
      ]);
      return res.json({
        twoFactorEnabled: preferenceResult.rows[0]?.two_factor_enabled || false,
        verified: userResult.rows[0]?.is_verified || false,
        activity: activityResult.rows,
      });
    } catch (error) {
      console.error("Patient security error:", error.message);
      return res.status(500).json({ message: "Unable to load security settings." });
    }
  });

  router.put("/security/password", async (req, res) => {
    if (rejectIfActingAs(req, res, "change the account password")) {
      return;
    }
    const currentPassword = req.body?.currentPassword;
    const newPassword = req.body?.newPassword;
    if (typeof currentPassword !== "string" || typeof newPassword !== "string" || newPassword.length < 10) {
      return res.status(400).json({ message: "Provide your current password and a new password of at least 10 characters." });
    }

    try {
      const userResult = await db.query(
        "SELECT password_hash FROM users WHERE id = $1",
        [principalUserIdFor(req)]
      );
      if (userResult.rows.length === 0 || !(await bcrypt.compare(currentPassword, userResult.rows[0].password_hash))) {
        return res.status(400).json({ message: "Your current password is incorrect." });
      }

      const passwordHash = await bcrypt.hash(newPassword, 12);
      await updatePasswordHash(db, {
        userId: principalUserIdFor(req),
        passwordHash,
      });
      return res.json({ message: "Your password has been updated." });
    } catch (error) {
      console.error("Password update error:", error.message);
      return res.status(500).json({ message: "Unable to update your password." });
    }
  });

  router.get("/notifications", async (req, res) => {
    try {
      let result;
      try {
        result = await db.query(
          `SELECT id, type, title, body, entity_type, entity_id, read_at, created_at
           FROM patient_portal_notifications
           WHERE user_id = $1
           ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
           LIMIT 200`,
          [userIdFor(req)]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        result = await db.query(
          `SELECT id, type, title, body, read_at, created_at
           FROM patient_portal_notifications
           WHERE user_id = $1
           ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
           LIMIT 200`,
          [userIdFor(req)]
        );
      }
      const unread = await db.query(
        `SELECT COUNT(*)::int AS count
         FROM patient_portal_notifications
         WHERE user_id = $1 AND read_at IS NULL`,
        [userIdFor(req)]
      );
      return res.json({
        notifications: result.rows.map((notification) => mapPatientNotification(notification)),
        unreadCount: Number(unread.rows[0]?.count || 0),
      });
    } catch (error) {
      console.error("Patient notifications error:", error.message);
      return res.status(500).json({ message: "Unable to load notifications." });
    }
  });

  router.patch("/notifications/read-all", async (req, res) => {
    try {
      const result = await db.query(
        `UPDATE patient_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND read_at IS NULL`,
        [userIdFor(req)]
      );
      return res.json({ markedRead: result.rowCount || 0 });
    } catch (error) {
      console.error("Patient mark all notifications read error:", error.message);
      return res.status(500).json({ message: "Unable to update notifications." });
    }
  });

  router.patch("/notifications/:id/read", async (req, res) => {
    try {
      const result = await db.query(
        `UPDATE patient_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND user_id = $2
         RETURNING id`,
        [req.params.id, userIdFor(req)]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Notification not found." });
      }
      return res.json({ message: "Notification marked as read." });
    } catch (error) {
      console.error("Mark notification read error:", error.message);
      return res.status(500).json({ message: "Unable to update the notification." });
    }
  });

  router.post("/walk-in-check-in", async (req, res) => {
    const token = stringValue(req.body?.token, 120);
    const userId = userIdFor(req);
    if (!token) {
      return res.status(400).json({ message: "A walk-in QR token is required." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      const validity = await staffWalkInQr.findValidWalkInQrSession(client, token);
      if (validity.status !== "valid") {
        const message =
          validity.status === "expired"
            ? "QR code expired. Please ask clinic staff to generate a new check-in QR."
            : validity.status === "revoked"
              ? "This QR code is no longer active. Ask staff to generate a new one."
              : "This QR code is not valid.";
        return res.status(410).json({ message, status: validity.status });
      }

      await client.query("BEGIN");
      transactionOpen = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_portal_queue'))");

      const sessionBranchId = validity.session.branch_id || null;
      if (!sessionBranchId) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "This QR code has no clinic branch. Ask staff to generate a new one.",
        });
      }
      let appointment = await staffCheckIn.findAppointmentForCheckIn(client, {
        patientId: userId,
        branchId: sessionBranchId,
      });
      if (!appointment) {
        const patientResult = await client.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, rfid_tag
           FROM users
           WHERE id::text = $1
           LIMIT 1`,
          [String(userId)]
        );
        const patient = patientResult.rows[0];
        if (!patient) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({ message: "Patient account not found." });
        }
        const accountStatus = String(patient.status || "").toLowerCase();
        if (
          !patient.is_verified ||
          patient.role?.toLowerCase() !== "patient" ||
          ["inactive", "disabled", "suspended", "rejected", "pending"].includes(accountStatus)
        ) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(403).json({ message: "This patient account is not eligible for check-in." });
        }
        const resolved = await staffCheckIn.resolveAppointmentForCheckIn(client, patient, {
          allowWalkIn: true,
          branchId: sessionBranchId,
        });
        if (!resolved.appointment) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({
            message: "No eligible appointment found for check-in today.",
          });
        }
        appointment = resolved.appointment;
      }

      const checkIn = await staffCheckIn.performStaffCheckIn(client, {
        appointment,
        staff: null,
        notifyClinicStaff,
        notifyClinicDentists,
        checkInMethod: "qr",
        branchId: sessionBranchId,
        patientId: userId,
      });

      try {
        await withSavepoint(client, "qr_redemption", () =>
          client.query(
            `INSERT INTO staff_walkin_qr_redemptions (
               session_id, patient_user_id, appointment_id, queue_entry_id
             ) VALUES ($1, $2, $3, $4)
             ON CONFLICT (session_id, patient_user_id) DO NOTHING`,
            [
              validity.session.id,
              String(userId),
              appointment.id,
              checkIn.queueEntry.id,
            ]
          )
        );
      } catch (redemptionError) {
        const setup = schemaError(redemptionError);
        if (setup) throw setup;
        throw redemptionError;
      }

      await client.query("COMMIT");
      transactionOpen = false;
      safeRecalculateQueueWaitEstimates(db, {
        fromPosition: 1,
        branchId: sessionBranchId,
      }).catch((estimateError) => {
        console.warn("Walk-in QR wait estimate skipped:", estimateError.message);
      });

      if (!checkIn.alreadyCheckedIn && clinicSms?.notifyQueueSms) {
        clinicSms
          .notifyQueueSms({
            userId,
            queueEntry: checkIn.queueEntry,
            actorRole: "patient",
            actorId: userId,
          })
          .catch((smsError) => console.warn("Walk-in QR check-in SMS failed:", smsError.message));
      }

      staffRfidEvents.recordRfidEvent({
        method: "qr",
        branchId: sessionBranchId,
        status: "success",
        message: checkIn.alreadyCheckedIn ? "Patient already checked in." : "Patient checked in from QR scan.",
        patient: {
          id: appointment.user_id,
          fullName: appointment.patient_name || "Patient",
        },
        appointment: mapAppointment(appointment),
        queue: {
          id: checkIn.queueEntry.id,
          token: checkIn.queueEntry.token,
          queueNumber: checkIn.queueEntry.token,
          status: checkIn.queueEntry.status,
          waitMinutes: Number(checkIn.queueEntry.estimated_wait_minutes || 0),
          checkedInAt: checkIn.queueEntry.checked_in_at || new Date().toISOString(),
        },
      });

      return res.status(checkIn.alreadyCheckedIn ? 200 : 201).json({
        message: checkIn.alreadyCheckedIn
          ? "You are already checked in."
          : "Check-in successful.",
        method: "qr",
        alreadyCheckedIn: checkIn.alreadyCheckedIn,
        patient: {
          id: appointment.user_id,
          fullName: appointment.patient_name || "Patient",
        },
        appointment: mapAppointment(appointment),
        queue: {
          id: checkIn.queueEntry.id,
          token: checkIn.queueEntry.token,
          queueNumber: checkIn.queueEntry.token,
          position: checkIn.queueEntry.position,
          status: checkIn.queueEntry.status,
          waitMinutes: Number(checkIn.queueEntry.estimated_wait_minutes || 0),
          checkedInAt: checkIn.queueEntry.checked_in_at || new Date().toISOString(),
          checkInMethod: checkIn.queueEntry.check_in_method || "qr",
        },
      });
    } catch (error) {
      if (transactionOpen) {
        await safeRollback(client);
      }
      if (staffWalkInQr.isMissingRelation(error) || error.code === "SETUP_REQUIRED") {
        const failure = checkInFailureResponse(error);
        logCheckInFailure("Walk-in QR redeem", error);
        return res.status(503).json({
          message: failure.message || "Walk-in QR check-in is not available. Ask staff for help.",
          code: failure.code,
        });
      }
      if (error.status) {
        return res.status(error.status).json({ message: checkInFailureResponse(error).message });
      }
      logCheckInFailure("Walk-in QR redeem", error);
      return res.status(500).json({ message: "Unable to complete walk-in check-in." });
    } finally {
      client.release();
    }
  });

  router.use((error, _req, res, next) => {
    if (!error) {
      return next();
    }
    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? "Documents must be 5 MB or smaller."
          : error.message || "The uploaded document is not valid.";
      return res.status(400).json({ message });
    }
    if (error.message?.includes("Only PDF")) {
      return res.status(400).json({ message: error.message || "The uploaded document is not valid." });
    }
    return next(error);
  });

  return router;
}

module.exports = {
  DENTISTS,
  SERVICES,
  createPatientPortalRouter,
};
