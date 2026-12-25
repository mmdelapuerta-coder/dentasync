// Local `npm start` must never die silently on Windows. Force development before
// dotenv/auth so template JWT_SECRET + npm's NODE_ENV=production cannot crash
// require-time secret checks. Production deploys should use `npm run start:prod`
// with DENTASYNC_PRODUCTION=true (or strong secrets + NODE_ENV=production).
(function forceLocalNpmStartEnv() {
  const lifecycle = String(process.env.npm_lifecycle_event || "");
  // Only the local start scripts — never `start:prod`.
  const fromNpmStart = lifecycle === "start" || lifecycle === "start:backend";
  if (!fromNpmStart) return;
  if (process.env.DENTASYNC_PRODUCTION === "true") return;
  process.env.NODE_ENV = "development";
})();

console.log("[DentaSync] loading server.js ...");

try {
  const fs = require("node:fs");
  const path = require("node:path");
  fs.appendFileSync(
    path.join(__dirname, "dentasync-start.log"),
    `server_boot=${new Date().toISOString()} node=${process.version} cwd=${process.cwd()} NODE_ENV=${process.env.NODE_ENV || ""} npm_lifecycle_event=${process.env.npm_lifecycle_event || ""}\n`,
    "utf8"
  );
} catch (_) {
  // ignore log write failures
}

require("./loadEnv").loadEnv();

// Belt-and-suspenders: also downgrade production+weak-secret npm boots.
const {
  normalizeLocalNpmStartEnv,
  resolveAppSecrets,
  createCorsOptions,
  applySecurityHeaders,
} = require("./lib/securityConfig");
if (normalizeLocalNpmStartEnv(process.env).changed) {
  console.warn(
    "⚠️ npm start had NODE_ENV=production without a strong JWT_SECRET; using development mode so the API can boot. Set a real JWT_SECRET (16+ chars, not a template placeholder) and NODE_ENV=production for production."
  );
}

const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const db = require("./db");
const branchCheckIn = require("./services/branchCheckIn");
const { createAuthRouter } = require("./routes/auth");
const { SERVICES: PATIENT_BOOKABLE_SERVICES, createPatientPortalRouter } = require("./routes/patientPortal");
const { createPublicClinicInfoHandler } = require("./routes/publicClinicInfo");
const { APPROVED_HMO_PROVIDERS } = require("./services/clinicAssistant");
const { createStaffPortalRouter } = require("./routes/staffPortal");
const { createAdminPortalRouter } = require("./routes/adminPortal");
const { createDentistPortalRouter } = require("./routes/dentistPortal");
const { createRecordAccessApprovalRouter } = require("./routes/recordAccessApproval");
const { createPostgresOtpStore } = require("./repositories/postgresOtpStore");
const { createPostgresPasswordResetStore } = require("./repositories/postgresPasswordResetStore");
const { createOtpService } = require("./services/otpService");
const { createPasswordResetService } = require("./services/passwordResetService");
const { notifyActiveStaff } = require("./services/staffNotifications");
const { notifyActiveAdmins } = require("./services/adminNotifications");
const { notifyDentists } = require("./services/dentistNotifications");
const {
  emailDeliveryIsConfigured,
  getMailConfig,
  probeGmailHttpsRelay,
  sendEmailOtp,
  sendPasswordResetEmail,
} = require("./services/emailDelivery");
const { authenticateToken } = require("./middleware/authMiddleware");
const {
  applyPrescriptionSchema,
  applyPrescriptionBranchSchema,
} = require("./services/prescriptionSchema");
const { applyAdminBackupSchema } = require("./services/backupSchema");
const {
  applyPasswordResetSchema,
  assertPasswordChangedAtReady,
} = require("./services/passwordResetSchema");

const app = express();
const { jwtSecret: JWT_SECRET, otpSecret: OTP_SECRET, passwordResetSecret: PASSWORD_RESET_SECRET } =
  resolveAppSecrets(process.env);

if (process.env.TRUST_PROXY === "true" || process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

const corsOptions = createCorsOptions(process.env);
app.use(
  cors({
    origin: corsOptions.origin,
    credentials: corsOptions.credentials,
  })
);
app.use(applySecurityHeaders);
app.use(express.json({ limit: "1mb" }));

// ==========================================
// REQUEST LOGGER MIDDLEWARE
// ==========================================
app.use((req, res, next) => {
  console.log(`📩 [${new Date().toLocaleTimeString()}] ${req.method} request to ${req.url}`);
  next();
});

const { createClinicSmsService } = require("./services/clinicSms");
const { createCleaningReminderJob } = require("./services/cleaningReminders");
const { createAppointmentReminderJob } = require("./services/appointmentReminderJob");
const { createUnproceededAppointmentCancelJob } = require("./services/unproceededAppointmentCancelJob");
const { createDocumentSyncCleanupJob } = require("./services/documentSyncCleanupJob");
const { createBackupScheduleJob, createInternalBackupCronHandler } = require("./services/backupRecovery");
const path = require("path");

const clinicSms = createClinicSmsService({
  db,
  semaphoreApiKey: process.env.SEMAPHORE_API_KEY || null,
  semaphoreSenderName: process.env.SEMAPHORE_SENDER_NAME || null,
  clinicName: process.env.CLINIC_NAME || "Amethyst Dental Clinic",
});
app.locals.clinicSms = clinicSms;
app.locals.sendClinicSms = (phone, message) =>
  clinicSms.sendClinicSms({
    phone,
    message,
    messageType: "manual",
    category: "general",
    respectPreferences: false,
  });

async function sendSmsOtp(toPhone, otpCode) {
  const result = await clinicSms.sendClinicSms({
    phone: toPhone,
    message: `Your DentaSync verification code is: ${otpCode}. Valid for 5 minutes.`,
    messageType: "otp",
    category: "otp",
    respectPreferences: false,
    actorRole: "system",
    actorId: "otp",
  });
  if (result.status === "failed" || result.status === "skipped") {
    console.log("⚠️ OTP SMS not sent:", result.reason || result.status);
  }
  return result;
}

const otpService = createOtpService({
  store: createPostgresOtpStore(db),
  deliverOtp: sendEmailOtp,
  otpSecret: OTP_SECRET,
});
const passwordResetService = createPasswordResetService({
  store: createPostgresPasswordResetStore(db),
  deliverResetLink: sendPasswordResetEmail,
  passwordResetSecret: PASSWORD_RESET_SECRET,
});

// ==========================================
// 1. HEALTH CHECK
// ==========================================
app.get("/", async (req, res) => {
  try {
    const result = await db.query("SELECT NOW()");
    res.json({ message: "DentaSync Backend API is running!", dbTime: result.rows[0].now });
  } catch (error) {
    res.status(500).json({ message: "Server running, but PostgreSQL failed to connect.", error: error.message });
  }
});

require("./routes/publicRfid").registerPublicRfidRoutes(app, {
  db,
  notifyActiveStaff,
  notifyDentists,
});

// Public waiting-room board (no private medical details).
app.get("/api/public/walk-in-check-in/:token", async (req, res) => {
  try {
    const staffWalkInQr = require("./services/staffWalkInQr");
    const validity = await staffWalkInQr.findValidWalkInQrSession(db, req.params.token);
    if (validity.status !== "valid") {
      return res.status(validity.status === "invalid" ? 404 : 410).json({
        status: validity.status,
        message:
          validity.status === "expired"
            ? "QR code expired. Please ask clinic staff to generate a new check-in QR."
            : validity.status === "revoked"
              ? "This QR code is no longer active."
              : "This QR code is not valid.",
        expiresAt: validity.session?.expires_at || null,
      });
    }
    return res.json({
      status: "valid",
      expiresAt: validity.session.expires_at,
      message: "Sign in with your patient account to complete clinic check-in.",
    });
  } catch (error) {
    const { schemaError, logCheckInFailure } = require("./services/postgresTxn");
    const setup = schemaError(error);
    if (setup) {
      logCheckInFailure("Public walk-in QR validate", error);
      return res.status(503).json({ message: setup.message, code: setup.code });
    }
    console.error("Public walk-in QR validate error:", error.message);
    return res.status(500).json({ message: "Unable to validate the walk-in QR code." });
  }
});

app.get(
  "/api/public/clinic-info",
  createPublicClinicInfoHandler({
    db,
    services: PATIENT_BOOKABLE_SERVICES,
    hmoProviders: APPROVED_HMO_PROVIDERS,
  })
);

app.get("/api/public/queue-display", async (req, res) => {
  try {
    const board = await branchCheckIn.publicQueueBoard(db, { monitor: req.query.monitor || "" });
    if (board.status !== 200) return res.status(board.status).json(board.body);
    return res.json({ ...board.body, updatedAt: new Date().toISOString() });
  } catch (error) {
    if (error?.code === "42P01" || error?.code === "42703") {
      return res.json({
        clinicName: process.env.CLINIC_NAME || "Amethyst Dental Clinic",
        updatedAt: new Date().toISOString(),
        nowServing: null,
        upNext: [],
        queue: [],
      });
    }
    console.error("Queue display error:", error.message);
    return res.status(500).json({ message: "Unable to load the queue display." });
  }
});

// ==========================================
// 2. AUTHENTICATION & USER MANAGEMENT
// ==========================================

app.use(
  "/api/auth",
  createAuthRouter({
    db,
    otpService,
    passwordResetService,
    authenticateToken,
    jwtSecret: JWT_SECRET,
  })
);

app.use(
  "/api/patient",
  createPatientPortalRouter({
    db,
    authenticateToken,
    notifyStaff: (notification) => notifyActiveStaff(db, notification),
    notifyAdmin: (notification) => notifyActiveAdmins(db, notification),
    notifyDentist: (notification) => notifyDentists(db, notification),
    clinicSms,
    jwtSecret: JWT_SECRET,
  })
);

app.use(
  "/api/staff",
  createStaffPortalRouter({
    db,
    authenticateToken,
    passwordResetService,
    notifyStaff: (notification) => notifyActiveStaff(db, notification),
    notifyDentist: (notification) => notifyDentists(db, notification),
    clinicSms,
  })
);

app.use(
  "/api/dentist",
  createDentistPortalRouter({
    db,
    authenticateToken,
    clinicSms,
    notifyDentist: (notification) => notifyDentists(db, notification),
    notifyStaff: (notification) => notifyActiveStaff(db, notification),
  })
);

app.use(
  "/api/admin",
  createAdminPortalRouter({
    db,
    authenticateToken,
    passwordResetService,
    emailDeliveryIsConfigured,
    notifyAdmin: (notification) => notifyActiveAdmins(db, notification),
    clinicSms,
  })
);

app.use(
  "/api/record-access",
  createRecordAccessApprovalRouter({
    db,
    authenticateToken,
  })
);

// ==========================================
// 4. EXTERNAL ROUTE MODULES
// ==========================================
// app.use("/api/appointments", require("./routes/appointments"));
// app.use("/api/users", require("./routes/users"));

// ==========================================
// 5. SERVER LISTENER (Always place at the bottom)
// ==========================================
const PORT = process.env.PORT || 5000;
const cleaningReminderJob = createCleaningReminderJob({ db, clinicSms });
const appointmentReminderJob = createAppointmentReminderJob({ db, clinicSms });
const documentSyncCleanupJob = createDocumentSyncCleanupJob({
  db,
  uploadDirectory: path.join(process.cwd(), "uploads", "admin-document-sync"),
});
const backupScheduleJob = createBackupScheduleJob({ db });
const unproceededAppointmentJob = createUnproceededAppointmentCancelJob({ db });
const {
  applyQueueDayClosureSchema,
  backfillHistoricalQueueDays,
  createQueueDayClosureJob,
  shouldApplyHistoricalQueueBackfillOnBoot,
} = require("./services/queueDayClosure");
const queueDayClosureJob = createQueueDayClosureJob({ db });
const queueSmsJob = clinicSms.createQueueSmsJob();
const { applyDocumentUploadConsentSchema } = require("./services/documentUploadConsent");
const { applyAppointmentBookingLimitsSchema } = require("./services/bookingLimits");

app.post(
  "/api/internal/backups/run",
  createInternalBackupCronHandler({
    runOnce: () => backupScheduleJob.runOnce(),
    env: process.env,
  })
);

async function assertRequiredAuthSchema() {
  await applyPasswordResetSchema(db);
  await assertPasswordChangedAtReady(db);
  console.log("Password revocation column ready (migration 003).");
}

if (require.main === module) {
  assertRequiredAuthSchema()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`✅ DentaSync server running on http://localhost:${PORT}`);
    console.log("Mounted APIs: /api/auth, /api/patient, /api/staff, /api/dentist, /api/admin");
    console.log("If the patient dashboard returns 404, you are not running this backend.");
    if (process.env.SEMAPHORE_API_KEY) {
      console.log("Clinic SMS: Semaphore API key loaded.");
    } else {
      console.log("Clinic SMS: SEMAPHORE_API_KEY is missing — staff/patient SMS will fail.");
    }
    if (emailDeliveryIsConfigured()) {
      const mail = getMailConfig();
      if (mail.httpsRelayConfigured) {
        console.log("Clinic email: Gmail HTTPS relay ready for OTP and prescription PDFs (Render Free compatible).");
        probeGmailHttpsRelay()
          .then((probe) => {
            if (!probe) return;
            if (probe.scriptReached) {
              console.log(
                `Clinic email OTP probe: Apps Script responded HTTP ${probe.status} (${probe.body})`
              );
            } else {
              console.log(
                `Clinic email OTP probe: URL did not run doPost HTTP ${probe.status} (${probe.body}). Copy the Web App URL that ends with /exec.`
              );
            }
          })
          .catch((error) => {
            console.log(`Clinic email OTP probe failed: ${error.message}`);
          });
      } else {
        console.log(`Clinic email OTP: Gmail SMTP ready (${mail.from}).`);
      }
    } else {
      console.log(
        "Clinic email OTP: set GMAIL_APPS_SCRIPT_URL on Render Free, or EMAIL_USER / EMAIL_PASS for local SMTP."
      );
    }
    cleaningReminderJob.start();
    appointmentReminderJob.start();
    documentSyncCleanupJob.start();
    backupScheduleJob.start();
    unproceededAppointmentJob.start();
    queueSmsJob.start();
    applyQueueDayClosureSchema(db)
      .then(async (result) => {
        console.log(`Queue day closure schema ready (${result.file}).`);
        try {
          if (!shouldApplyHistoricalQueueBackfillOnBoot(process.env)) {
            console.log(
              "Historical queue backfill skipped. Set QUEUE_EOD_HISTORICAL_BACKFILL=apply on Render if leftover In Treatment tickets remain."
            );
          } else {
            const applied = await backfillHistoricalQueueDays(db, new Date(), { dryRun: false });
            const before = applied.before || {};
            console.log(
              `Historical queue backfill: open=${before.eligibleOpen ?? 0} cancel=${before.proposedCancel ?? 0} needs_review=${before.proposedNeedsReview ?? 0} closed=${applied.closed} remaining=${applied.remainingOpen}`
            );
          }
        } catch (error) {
          console.error("Historical queue backfill failed:", error.message);
        }
        queueDayClosureJob.start();
      })
      .catch((error) => {
        console.error("Queue day closure schema apply failed:", error.message);
      });
    applyPrescriptionSchema(db)
      .then(() => applyPrescriptionBranchSchema(db))
      .then(() => console.log("Prescription tables ready (CREATE IF NOT EXISTS)."))
      .catch((error) => {
        console.error("Prescription schema apply failed:", error.message);
      });
    applyAdminBackupSchema(db)
      .then((result) => console.log(`Backup catalog columns ready (${result.file}).`))
      .catch((error) => {
        console.error("Backup schema apply failed:", error.message);
      });
    applyDocumentUploadConsentSchema(db)
      .then((result) => console.log(`Document-upload consent schema ready (${result.file}).`))
      .catch((error) => {
        console.error("Document-upload consent schema apply failed:", error.message);
      });
    applyAppointmentBookingLimitsSchema(db)
      .then((result) => console.log(`Appointment booking limits schema ready (${result.file}).`))
      .catch((error) => {
        console.error("Appointment booking limits schema apply failed:", error.message);
      });
    console.log("Cleaning reminder SMS job scheduled (every 4–6 months based on last visit).");
    console.log("Appointment reminder SMS job scheduled (24h and 10h before confirmed visits).");
    console.log("Document sync temporary scans expire after 24 hours (server clock).");
    console.log(
      "Backup scheduler: in-process timer is not independent proof. Configure a Render Cron Job for npm run backup:scheduled or POST /api/internal/backups/run. Recovery readiness uses lastCronAt, not BACKUP_EXTERNAL_SCHEDULER alone."
    );
    console.log("Pending and confirmed appointments are cancelled after their scheduled clinic time if the patient has not checked in.");
    console.log("Queue entries close at 6:00 PM Asia/Manila: Waiting/Called → Cancelled (not no-show), In Treatment → dentist end-of-day review.");
    console.log("Queue SMS: Called on dentist/staff Called transition; approaching-turn when next in that dentist's lane with ≤10 minutes remaining.");
      });
    })
    .catch((error) => {
      console.error("Refusing to serve traffic: password_changed_at schema is missing.", error.message);
      process.exit(1);
    });
}

module.exports = app;