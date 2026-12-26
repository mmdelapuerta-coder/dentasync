"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const clinicalPatients = require("../services/clinicalPatients");
const patientData = require("../services/patientData");
const recordAccess = require("../services/recordAccess");
const medicalDocuments = require("../services/medicalDocuments");
const { rememberFromFile, resolveStoredDocument } = require("../services/clinicUploadBlobs");
const { writeAdminAudit } = require("../services/adminAudit");
const { isReviewableQueueStatus } = require("../services/queueStatuses");
const { finalizeNeedsReviewVisit } = require("../services/queueDayClosure");
const { safeRecalculateQueueWaitEstimates } = require("../services/queueWaitPrediction");
const { markQueueServingStarted, recordTreatmentStart } = require("../services/treatmentDuration");

const DEFAULT_UPLOAD_DIR = path.join(process.cwd(), "uploads", "patient-portal");
const XRAY_UPLOAD_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const XRAY_MAX_BYTES = 5 * 1024 * 1024;

function stringValue(value, maxLength = 500) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function serializeTreatment(row) {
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
    originatingBranchId: row.originatingBranchId || row.originating_branch_id || null,
    ...patientData.paymentSummary(row.amountCharged, row.amountPaid),
    appointmentId: row.appointmentId,
    queueEntryId: row.queueEntryId || null,
    visitSequence: row.visitSequence || null,
    startedAt: row.startedAt || null,
    completedAt: row.completedAt || null,
  };
}

function staffActor(req) {
  return { id: req.staff.id, role: "staff" };
}

function staffName(req) {
  return `${req.staff.first_name || ""} ${req.staff.last_name || ""}`.trim() || "Clinic Staff";
}

async function assertStaffCanMutateTreatment(db, recordId, treatmentId, branchId) {
  const existing = await db.query(
    `SELECT id, originating_branch_id
     FROM clinic_patient_treatments
     WHERE id = $1 AND clinical_record_id = $2
     LIMIT 1`,
    [treatmentId, recordId]
  ).catch(async (error) => {
    if (error?.code !== "42703") throw error;
    return db.query(
      `SELECT id FROM clinic_patient_treatments WHERE id = $1 AND clinical_record_id = $2 LIMIT 1`,
      [treatmentId, recordId]
    );
  });
  const row = existing.rows[0];
  if (!row) {
    const error = new Error("Treatment not found.");
    error.status = 404;
    throw error;
  }
  if (row.originating_branch_id != null && !recordAccess.staffCanViewTreatment(row, branchId)) {
    const error = new Error("Patient record not found.");
    error.status = 404;
    throw error;
  }
  return row;
}

function attachStaffClinicalMutations(router, { db, requireStaffEligibleRecord, scheduleApproachingQueueSms, notifyStaff = async () => {} }) {
  const uploadDirectory = DEFAULT_UPLOAD_DIR;
  fs.mkdirSync(uploadDirectory, { recursive: true });
  const xrayUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDirectory),
      filename: (_req, file, callback) => {
        const extension = path.extname(file.originalname || "").toLowerCase();
        const safeExt = [".pdf", ".jpg", ".jpeg", ".png", ".webp"].includes(extension) ? extension : "";
        callback(null, `${crypto.randomUUID()}${safeExt}`);
      },
    }),
    limits: { fileSize: XRAY_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (!XRAY_UPLOAD_TYPES.has(file.mimetype)) {
        return callback(new Error("Only PDF, JPG, PNG, and WEBP x-ray files are accepted."));
      }
      callback(null, true);
    },
  });

  router.post("/patients/:id/treatments", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const detail = opened.detail;
      const careBranchId = opened.branchId;
      const dentistName =
        stringValue(req.body?.dentistName, 160) || staffName(req);
      const procedureBodies = Array.isArray(req.body?.procedures) ? req.body.procedures : [req.body];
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
      const requestedCurrentVisit = Boolean(
        req.body?.forCurrentVisit ?? procedureBodies.some((item) => item?.forCurrentVisit)
      );
      if (!queueEntryId && detail?.record?.linkedUserId && (requestedCurrentVisit || procedureBodies.length > 1)) {
        const activeQueue = await clinicalPatients.findActiveQueueForUser(db, detail.record.linkedUserId, {
          branchId: careBranchId,
        });
        if (activeQueue) {
          queueEntryId = Number(activeQueue.id);
          appointmentId = appointmentId || Number(activeQueue.appointment_id) || null;
        }
      }
      if (queueEntryId) {
        const visit = await clinicalPatients.loadQueueEntryForRecord(db, {
          queueEntryId,
          linkedUserId: detail.record.linkedUserId,
          branchId: careBranchId,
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
      }
      const forCurrentVisit = Boolean(requestedCurrentVisit || queueEntryId);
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
        if (String(status || "").toLowerCase() === "in_progress") hasInProgress = true;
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
          amountPaid: body?.amountPaid || 0,
          appointmentId,
          queueEntryId: forCurrentVisit ? queueEntryId : null,
          visitSequence: forCurrentVisit ? visitSequence + index : null,
          originatingBranchId: careBranchId,
        };
      });
      const rows =
        inputs.length === 1
          ? [await clinicalPatients.addClinicalTreatment(db, recordId, inputs[0], staffActor(req))]
          : await clinicalPatients.addClinicalTreatmentsBatch(db, recordId, inputs, staffActor(req));
      const started = rows.find((row) => String(row.status || "").toLowerCase() === "in_progress");
      if (started && queueEntryId) {
        await recordTreatmentStart(db, {
          patientUserId: detail?.record?.linkedUserId || null,
          appointmentId,
          queueEntryId,
          procedureType: started.treatment,
          dentistId: null,
          treatmentId: started.id,
        });
        await markQueueServingStarted(db, queueEntryId);
      }
      await safeRecalculateQueueWaitEstimates(db, { fromPosition: 1, branchId: careBranchId });
      scheduleApproachingQueueSms(careBranchId);
      for (const row of rows) {
        writeAdminAudit(db, {
          actorId: String(req.staff.id),
          actorName: staffName(req),
          actorRole: "staff",
          action: "Treatment Added",
          targetType: "clinical_treatment",
          targetId: String(row.id),
          targetLabel: row.treatment,
          result: "success",
          detail: `Patient record ${recordId}. Branch ${careBranchId}.`,
          ipAddress: req.ip || null,
        }).catch(() => {});
      }
      const serialized = rows.map(serializeTreatment);
      return res.status(201).json({
        message:
          serialized.length === 1
            ? "Treatment record saved successfully. Dental chart updated from this treatment."
            : `${serialized.length} procedures saved together. Dental chart and queue estimates updated.`,
        treatment: serialized[0],
        treatments: serialized,
        chartSynced: serialized.some((row) => Boolean(row.toothNumber)),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message, procedureIndex: error.procedureIndex });
      }
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Staff treatment create error:", error.message);
      return res.status(500).json({ message: "Unable to save the treatment." });
    }
  });

  router.put("/patients/:id/treatments/:treatmentId", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const treatmentId = Number.parseInt(req.params.treatmentId, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !Number.isSafeInteger(treatmentId) || treatmentId <= 0) {
      return res.status(400).json({ message: "A valid patient record and treatment id are required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      await assertStaffCanMutateTreatment(db, recordId, treatmentId, opened.branchId);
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
          amountPaid: req.body?.amountPaid,
          status: req.body?.status,
        },
        staffActor(req)
      );
      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: staffName(req),
        actorRole: "staff",
        action: "Treatment Edited",
        targetType: "clinical_treatment",
        targetId: String(row.id),
        targetLabel: row.treatment,
        result: "success",
        detail: `Patient record ${recordId}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});
      await safeRecalculateQueueWaitEstimates(db, { fromPosition: 1, branchId: opened.branchId });
      scheduleApproachingQueueSms(opened.branchId);
      return res.json({
        message: "Treatment updated. Dental chart recalculated from the treatment history.",
        treatment: serializeTreatment(row),
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Staff treatment update error:", error.message);
      return res.status(500).json({ message: "Unable to update the treatment." });
    }
  });

  router.delete("/patients/:id/treatments/:treatmentId", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const treatmentId = Number.parseInt(req.params.treatmentId, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !Number.isSafeInteger(treatmentId) || treatmentId <= 0) {
      return res.status(400).json({ message: "A valid patient record and treatment id are required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      await assertStaffCanMutateTreatment(db, recordId, treatmentId, opened.branchId);
      const row = await clinicalPatients.deleteClinicalTreatment(db, recordId, treatmentId, staffActor(req));
      writeAdminAudit(db, {
        actorId: String(req.staff.id),
        actorName: staffName(req),
        actorRole: "staff",
        action: "Treatment Deleted",
        targetType: "clinical_treatment",
        targetId: String(treatmentId),
        targetLabel: row?.treatment || String(treatmentId),
        result: "success",
        detail: `Patient record ${recordId}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});
      await safeRecalculateQueueWaitEstimates(db, { fromPosition: 1, branchId: opened.branchId });
      scheduleApproachingQueueSms(opened.branchId);
      return res.json({ message: "Treatment deleted. Dental chart recalculated from remaining treatments." });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Staff treatment delete error:", error.message);
      return res.status(500).json({ message: "Unable to delete the treatment." });
    }
  });

  router.put("/patients/:id/dental-chart", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : null;
    const singleTooth = stringValue(req.body?.toothNumber, 20);
    if (!entries && !singleTooth) {
      return res.status(400).json({ message: "Provide entries[] or toothNumber with chart fields." });
    }
    function normalizeEntry(entry) {
      const toothNumber = stringValue(entry?.toothNumber || entry?.tooth, 20);
      const conditions = Array.isArray(entry?.conditions)
        ? entry.conditions.map((item) => stringValue(String(item), 80)).filter(Boolean)
        : stringValue(entry?.conditionLabel || entry?.condition, 120)
          ? [stringValue(entry?.conditionLabel || entry?.condition, 120)]
          : ["healthy"];
      const treatments = Array.isArray(entry?.treatments)
        ? entry.treatments.map((item) => stringValue(String(item), 80)).filter(Boolean)
        : [];
      return {
        toothNumber,
        conditionLabel: conditions[0] || "healthy",
        conditions,
        treatments,
        status: stringValue(entry?.status || entry?.toothStatus, 40) || "healthy",
        notes: stringValue(entry?.notes, 2000),
      };
    }
    const normalizedEntries = (entries ? entries.map(normalizeEntry) : [normalizeEntry(req.body)]).filter(
      (entry) => entry.toothNumber
    );
    if (!normalizedEntries.length) {
      return res.status(400).json({ message: "At least one valid chart entry is required." });
    }
    const client = await db.connect();
    try {
      await requireStaffEligibleRecord(req, recordId);
      await client.query("BEGIN");
      const record = await client.query(
        `SELECT id FROM clinic_patient_records
         WHERE id = $1 AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1 FOR UPDATE`,
        [recordId]
      );
      if (!record.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Patient record not found." });
      }
      const staffId = String(req.staff.id);
      const saved = [];
      for (const entry of normalizedEntries) {
        let result;
        try {
          result = await client.query(
            `INSERT INTO clinic_dental_chart_entries (
               clinical_record_id, tooth_number, condition_label, notes,
               created_by, created_by_role, tooth_status, conditions_json, treatments_json, updated_by
             ) VALUES ($1, $2, $3, $4, $5, 'staff', $6, $7::jsonb, $8::jsonb, $5)
             ON CONFLICT (clinical_record_id, tooth_number) DO UPDATE SET
               condition_label = EXCLUDED.condition_label,
               notes = EXCLUDED.notes,
               tooth_status = EXCLUDED.tooth_status,
               conditions_json = EXCLUDED.conditions_json,
               treatments_json = EXCLUDED.treatments_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = CURRENT_TIMESTAMP
             RETURNING id, tooth_number, condition_label, notes, tooth_status, conditions_json, treatments_json`,
            [
              recordId,
              entry.toothNumber,
              entry.conditionLabel,
              entry.notes,
              staffId,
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
             ) VALUES ($1, $2, $3, $4, $5, 'staff')
             ON CONFLICT (clinical_record_id, tooth_number) DO UPDATE SET
               condition_label = EXCLUDED.condition_label,
               notes = EXCLUDED.notes,
               updated_at = CURRENT_TIMESTAMP
             RETURNING id, tooth_number, condition_label, notes`,
            [recordId, entry.toothNumber, entry.conditionLabel, entry.notes, staffId]
          );
        }
        saved.push({ ...result.rows[0], _entry: entry });
      }
      await client.query("COMMIT");
      return res.json({
        message: "Dental chart updated successfully.",
        patientId: recordId,
        entries: saved.map((row) => {
          const conditions = Array.isArray(row.conditions_json)
            ? row.conditions_json
            : row._entry?.conditions || (row.condition_label ? [row.condition_label] : []);
          const treatments = Array.isArray(row.treatments_json) ? row.treatments_json : row._entry?.treatments || [];
          return {
            id: row.id,
            toothNumber: row.tooth_number,
            conditionLabel: row.condition_label,
            conditions,
            condition: conditions,
            treatments,
            status: row.tooth_status || row._entry?.status || "healthy",
            notes: row.notes || "",
          };
        }),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Staff dental chart save error:", error.message);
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
      await requireStaffEligibleRecord(req, recordId);
      const result = await db.query(
        `DELETE FROM clinic_dental_chart_entries
         WHERE clinical_record_id = $1 AND tooth_number = $2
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
      if (error.status) return res.status(error.status).json({ message: error.message });
      return res.status(500).json({ message: "Unable to remove the dental chart entry." });
    }
  });

  router.post("/patients/:id/queue-visits/:queueId/review", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    const queueId = Number.parseInt(req.params.queueId, 10);
    const outcome = stringValue(req.body?.outcome, 40)?.toLowerCase();
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || !Number.isSafeInteger(queueId) || queueId <= 0) {
      return res.status(400).json({ message: "A valid patient record and visit are required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const linkedUserId = opened.detail?.record?.linkedUserId;
      if (!linkedUserId) {
        return res.status(409).json({ message: "This clinical record is not linked to a patient visit." });
      }
      const saved = await finalizeNeedsReviewVisit(db, {
        queueId,
        patientUserId: linkedUserId,
        branchId: opened.branchId,
        outcome,
        reason: stringValue(req.body?.reason, 500),
        actor: {
          actorId: req.staff.id,
          actorName: staffName(req),
          actorRole: "staff",
        },
      });
      return res.json({
        message:
          saved.status === "completed"
            ? "Visit marked Completed after review."
            : "Visit marked Cancelled after review.",
        visit: {
          queueEntryId: Number(saved.id),
          token: saved.token,
          status: saved.status,
          checkedInAt: saved.checked_in_at,
          reviewedAt: saved.reviewed_at,
        },
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      return res.status(500).json({ message: "Unable to finalize this visit." });
    }
  });

  router.put("/patients/:id/wellness-assessment", async (_req, res) => {
    return res.status(403).json({
      message: "Dental wellness assessments can only be saved by an authorized dentist.",
    });
  });

  router.post("/patients/:id/record-access", (_req, res) => {
    return res.status(403).json({
      message: "Cross-branch record access is limited to dentists and authorizing administrators.",
    });
  });
  router.post("/patients/:id/access-challenges", (_req, res) => {
    return res.status(403).json({
      message: "Cross-branch record access is limited to dentists and authorizing administrators.",
    });
  });
  router.post("/patients/:id/access-requests", (_req, res) => {
    return res.status(403).json({
      message: "Cross-branch record access is limited to dentists and authorizing administrators.",
    });
  });

  router.post("/patients/:id/xrays", (req, res) => {
    xrayUpload.single("xray")(req, res, async (uploadError) => {
      if (uploadError) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        const tooLarge = uploadError.code === "LIMIT_FILE_SIZE";
        return res.status(400).json({
          message: tooLarge
            ? "X-ray files must be 5 MB or smaller."
            : uploadError.message || "Choose a PDF, JPG, PNG, or WEBP x-ray file.",
        });
      }
      if (!req.file) {
        return res.status(400).json({ message: "Choose a PDF, JPG, PNG, or WEBP x-ray file." });
      }
      const recordId = Number.parseInt(req.params.id, 10);
      if (!Number.isSafeInteger(recordId) || recordId <= 0) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ message: "A valid patient record ID is required." });
      }
      try {
        const opened = await requireStaffEligibleRecord(req, recordId);
        const linkedUserId = opened.detail.record.linkedUserId;
        if (!linkedUserId) {
          fs.unlink(req.file.path, () => {});
          return res.status(409).json({
            message: "X-ray uploads need a linked patient account for this record.",
          });
        }
        const documentId = crypto.randomUUID();
        const originalName = String(req.file.originalname || "x-ray").replace(/[\r\n"]/g, "").slice(0, 200);
        try {
          await db.query(
            `INSERT INTO patient_portal_documents (
               id, user_id, document_type, original_name, stored_name, mime_type, byte_size, originating_branch_id
             ) VALUES ($1, $2, 'xray', $3, $4, $5, $6, $7)`,
            [
              documentId,
              String(linkedUserId),
              originalName,
              req.file.filename,
              req.file.mimetype,
              req.file.size,
              opened.branchId,
            ]
          );
        } catch (columnError) {
          if (columnError?.code !== "42703") throw columnError;
          await db.query(
            `INSERT INTO patient_portal_documents (
               id, user_id, document_type, original_name, stored_name, mime_type, byte_size
             ) VALUES ($1, $2, 'xray', $3, $4, $5, $6)`,
            [
              documentId,
              String(linkedUserId),
              originalName,
              req.file.filename,
              req.file.mimetype,
              req.file.size,
            ]
          );
        }
        rememberFromFile(db, {
          relativePath: `uploads/patient-portal/${req.file.filename}`,
          filePath: req.file.path,
        }).catch(() => {});
        writeAdminAudit(db, {
          actorId: String(req.staff.id),
          actorName: staffName(req),
          actorRole: "staff",
          action: "X-ray Uploaded",
          targetType: "patient_document",
          targetId: documentId,
          targetLabel: originalName,
          result: "success",
          detail: `Patient record ${recordId}. Branch ${opened.branchId}.`,
          ipAddress: req.ip || null,
        }).catch(() => {});
        Promise.resolve(
          notifyStaff({
            type: "document",
            title: "X-ray upload",
            body: "Staff uploaded an x-ray for a patient record.",
            entityType: "document",
            entityId: documentId,
            branchId: opened.branchId,
          })
        ).catch(() => {});
        return res.status(201).json({
          message: "X-ray saved to this patient record.",
          document: {
            id: documentId,
            name: originalName,
            mimeType: req.file.mimetype,
            size: req.file.size,
            documentType: "xray",
            uploadedAt: new Date().toISOString(),
          },
        });
      } catch (error) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        if (error.status) return res.status(error.status).json({ message: error.message });
        console.error("Staff x-ray upload error:", error.message);
        return res.status(500).json({ message: "Unable to save the x-ray." });
      }
    });
  });

  router.get("/patients/:id/xrays/:documentId/download", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      if (!linkedUserId) return res.status(404).json({ message: "Document not found." });
      let result;
      try {
        result = await db.query(
          `SELECT original_name, stored_name, mime_type, originating_branch_id
           FROM patient_portal_documents
           WHERE id = $1 AND user_id = $2 AND document_type = 'xray'
           LIMIT 1`,
          [req.params.documentId, String(linkedUserId)]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        result = await db.query(
          `SELECT original_name, stored_name, mime_type
           FROM patient_portal_documents
           WHERE id = $1 AND user_id = $2 AND document_type = 'xray'
           LIMIT 1`,
          [req.params.documentId, String(linkedUserId)]
        );
      }
      const document = result.rows[0];
      if (!document) return res.status(404).json({ message: "Document not found." });
      const origin = document.originating_branch_id;
      if (origin != null && origin !== "" && String(origin) !== String(opened.branchId)) {
        return res.status(404).json({ message: "Document not found." });
      }
      const resolved = await resolveStoredDocument(db, {
        uploadDirectory,
        storedName: document.stored_name,
      });
      if (!resolved) {
        return res.status(404).json({ message: "File missing, please re-upload.", code: "FILE_MISSING" });
      }
      const filePath = resolved.filePath;
      const safeName = String(document.original_name || "x-ray").replace(/[\r\n"]/g, "");
      const mime = XRAY_UPLOAD_TYPES.has(String(document.mime_type || "").toLowerCase())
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
      if (error.status) return res.status(error.status).json({ message: error.message });
      return res.status(500).json({ message: "Unable to download the x-ray." });
    }
  });

  router.get("/patients/:id/medical-documents/:documentId/download", async (req, res) => {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      return res.status(400).json({ message: "A valid patient record ID is required." });
    }
    try {
      const opened = await requireStaffEligibleRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      if (!linkedUserId) return res.status(404).json({ message: "Document not found." });
      let result;
      try {
        result = await db.query(
          `SELECT original_name, stored_name, mime_type, originating_branch_id
           FROM patient_portal_documents
           WHERE id = $1 AND user_id = $2 AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, String(linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        result = await db.query(
          `SELECT original_name, stored_name, mime_type
           FROM patient_portal_documents
           WHERE id = $1 AND user_id = $2 AND document_type = $3
           LIMIT 1`,
          [req.params.documentId, String(linkedUserId), medicalDocuments.DOCUMENT_TYPE]
        );
      }
      const document = result.rows[0];
      if (!document) return res.status(404).json({ message: "Document not found." });
      const origin = document.originating_branch_id;
      if (origin != null && origin !== "" && String(origin) !== String(opened.branchId)) {
        return res.status(404).json({ message: "Document not found." });
      }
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
      if (error.status) return res.status(error.status).json({ message: error.message });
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
      const opened = await requireStaffEligibleRecord(req, recordId);
      if (!opened.detail.record.linkedUserId) {
        return res.status(404).json({ message: "Document not found." });
      }
      const reviewerName = staffName(req);
      let result;
      try {
        result = await db.query(
          `UPDATE patient_portal_documents
           SET status = 'reviewed',
               reviewed_at = CURRENT_TIMESTAMP,
               reviewed_by = $1,
               reviewed_by_name = $2
           WHERE id = $3 AND user_id = $4 AND document_type = $5
           RETURNING *`,
          [
            String(req.staff.id),
            reviewerName,
            req.params.documentId,
            String(opened.detail.record.linkedUserId),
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
      if (!result.rows.length) return res.status(404).json({ message: "Document not found." });
      const origin = result.rows[0].originating_branch_id;
      if (origin != null && origin !== "" && String(origin) !== String(opened.branchId)) {
        return res.status(404).json({ message: "Document not found." });
      }
      return res.json({
        document: medicalDocuments.mapMedicalDocument(result.rows[0]),
        message:
          "Marked as reviewed. This records that the file was seen; it does not automatically grant medical clearance.",
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      return res.status(500).json({ message: "Unable to update the medical document." });
    }
  });
}

module.exports = { attachStaffClinicalMutations, serializeTreatment };
