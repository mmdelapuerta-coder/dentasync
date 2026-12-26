"use strict";

const fs = require("fs");
const path = require("path");
const multer = require("multer");
const medicalDocuments = require("../services/medicalDocuments");
const clinicalDocuments = require("../services/clinicalDocuments");
const { rememberFromFile, resolveStoredDocument } = require("../services/clinicUploadBlobs");
const { writeAdminAudit } = require("../services/adminAudit");

function attachClinicalDocumentRoutes(router, {
  db,
  openRecord,
  filterDocuments = (rows) => rows,
  uploadDirectory,
  notifyStaff = async () => {},
}) {
  fs.mkdirSync(uploadDirectory, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDirectory),
      filename: (_req, file, callback) => {
        const extension = path.extname(file.originalname || "").toLowerCase();
        const safeExt = [".pdf", ".jpg", ".jpeg", ".png", ".webp"].includes(extension) ? extension : "";
        callback(null, `${clinicalDocuments.newDocumentId()}${safeExt}`);
      },
    }),
    limits: { fileSize: clinicalDocuments.MAX_UPLOAD_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (!clinicalDocuments.ALLOWED_MIME.has(file.mimetype)) {
        return callback(new Error("Only PDF, JPG, PNG, and WEBP dental documents are accepted."));
      }
      callback(null, true);
    },
  });

  function parseRecordId(req, res) {
    const recordId = Number.parseInt(req.params.id, 10);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) {
      res.status(400).json({ message: "A valid patient record ID is required." });
      return null;
    }
    return recordId;
  }

  function sendOpenedError(res, error, fallback) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    return res.status(500).json({ message: fallback });
  }

  async function handleUpload(req, res, { forceXray = false } = {}) {
    const file = req.file || null;
    if (!file) {
      return res.status(400).json({ message: "Choose a PDF, JPG, PNG, or WEBP dental document." });
    }
    const recordId = parseRecordId(req, res);
    if (!recordId) {
      fs.unlink(file.path, () => {});
      return undefined;
    }
    try {
      if (medicalDocuments.ALLOWED_MIME.has(String(file.mimetype || "").toLowerCase())) {
        medicalDocuments.validateMedicalUpload(file);
      }
      const opened = await openRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      if (!linkedUserId) {
        fs.unlink(file.path, () => {});
        return res.status(409).json({
          message: "Document uploads need a linked patient account for this record.",
        });
      }
      const category = forceXray
        ? clinicalDocuments.resolveClinicCategory("xray")
        : clinicalDocuments.resolveClinicCategory(req.body?.category || req.body?.documentType || "supporting");
      const documentId = clinicalDocuments.newDocumentId();
      const originalName = clinicalDocuments.sanitizeOriginalName(file.originalname, category.label);
      const notes = clinicalDocuments.sanitizeNotes(req.body?.notes);
      const inserted = await clinicalDocuments.insertClinicDocument(db, {
        id: documentId,
        userId: linkedUserId,
        documentType: category.documentType,
        originalName,
        storedName: file.filename,
        mimeType: file.mimetype,
        byteSize: file.size,
        category: category.label,
        notes,
        originatingBranchId: opened.branchId || null,
        uploadedByRole: opened.actor.role,
        uploadedBy: String(opened.actor.id),
      });
      rememberFromFile(db, {
        relativePath: `uploads/patient-portal/${file.filename}`,
        filePath: file.path,
      }).catch(() => {});
      writeAdminAudit(db, {
        actorId: String(opened.actor.id),
        actorName: opened.actor.name,
        actorRole: opened.actor.role,
        action: "Dental Document Uploaded",
        targetType: "patient_document",
        targetId: documentId,
        targetLabel: originalName,
        result: "success",
        detail: `Patient record ${recordId}. Category ${category.label}.`,
        ipAddress: req.ip || null,
      }).catch(() => {});
      Promise.resolve(
        notifyStaff({
          type: "document",
          title: "Dental document upload",
          body: `${opened.actor.role === "dentist" ? "A dentist" : "Clinic staff"} uploaded a dental document for a patient record.`,
          entityType: "document",
          entityId: documentId,
          branchId: opened.branchId || null,
        })
      ).catch(() => {});
      const mapped = clinicalDocuments.mapDentalDocument({
        id: documentId,
        original_name: originalName,
        mime_type: file.mimetype,
        byte_size: file.size,
        created_at: new Date().toISOString(),
        document_type: category.documentType,
        category: category.label,
        notes,
        uploaded_by_role: opened.actor.role,
        retention_review_at: inserted.retentionReviewAt,
        retention_status: inserted.retentionStatus,
        status: "uploaded",
      });
      return res.status(201).json({
        message: "Document saved to this patient record.",
        document: mapped,
        policy: clinicalDocuments.RETENTION_POLICY_NOTE,
      });
    } catch (error) {
      if (file?.path) fs.unlink(file.path, () => {});
      if (error.status) return res.status(error.status).json({ message: error.message });
      return res.status(500).json({ message: error.message || "Unable to save the dental document." });
    }
  }

  function acceptUpload(req, res, next) {
    const run = upload.any();
    run(req, res, (uploadError) => {
      if (uploadError) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        const tooLarge = uploadError.code === "LIMIT_FILE_SIZE";
        return res.status(400).json({
          message: tooLarge
            ? "Dental documents must be 5 MB or smaller."
            : uploadError.message || "Choose a PDF, JPG, PNG, or WEBP dental document.",
        });
      }
      const files = req.files || [];
      req.file = files.find((item) => ["file", "document", "xray"].includes(item.fieldname)) || files[0] || req.file;
      return next();
    });
  }

  router.get("/patients/:id/dental-documents", async (req, res) => {
    const recordId = parseRecordId(req, res);
    if (!recordId) return undefined;
    try {
      const opened = await openRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      let result;
      if (linkedUserId) {
        result = await clinicalDocuments.listDentalDocuments(db, linkedUserId);
      } else {
        // Walk-in / clinic-only record: documents attached to this clinical record.
        try {
          result = await db.query(
            `SELECT id, original_name, mime_type, byte_size, created_at, document_type,
                    originating_branch_id, category, notes, uploaded_by_role,
                    retention_review_at, retention_status, status
             FROM patient_portal_documents
             WHERE record_id = $1
               AND document_type = ANY($2::text[])
             ORDER BY created_at DESC`,
            [recordId, clinicalDocuments.DENTAL_DOCUMENT_TYPES]
          );
        } catch (error) {
          if (error.code !== "42703" && error.code !== "42P01") throw error;
          result = { rows: [] };
        }
      }
      const seen = new Set();
      const documents = filterDocuments(result.rows || [], opened)
        .filter((row) => {
          const key = String(row.id);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((row) => clinicalDocuments.mapDentalDocument(row));
      return res.json({
        documents,
        policy: clinicalDocuments.RETENTION_POLICY_NOTE,
      });
    } catch (error) {
      return sendOpenedError(res, error, "Unable to load dental documents.");
    }
  });

  router.get("/patients/:id/dental-documents/:documentId/download", async (req, res) => {
    const recordId = parseRecordId(req, res);
    if (!recordId) return undefined;
    try {
      const opened = await openRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      const ownerSql = linkedUserId ? "user_id = $2" : "record_id = $2";
      const ownerValue = linkedUserId ? String(linkedUserId) : recordId;
      let result;
      try {
        result = await db.query(
          `SELECT original_name, stored_name, mime_type, originating_branch_id, document_type
           FROM patient_portal_documents
           WHERE id = $1 AND ${ownerSql} AND document_type = ANY($3::text[])
           LIMIT 1`,
          [req.params.documentId, ownerValue, clinicalDocuments.DENTAL_DOCUMENT_TYPES]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        result = await db.query(
          `SELECT original_name, stored_name, mime_type, document_type
           FROM patient_portal_documents
           WHERE id = $1 AND ${ownerSql} AND document_type = ANY($3::text[])
           LIMIT 1`,
          [req.params.documentId, ownerValue, clinicalDocuments.DENTAL_DOCUMENT_TYPES]
        );
      }
      const visible = filterDocuments(result.rows || [], opened);
      if (!visible.length) return res.status(404).json({ message: "Document not found." });
      const document = visible[0];
      const resolved = await resolveStoredDocument(db, {
        uploadDirectory,
        storedName: document.stored_name,
      });
      if (!resolved) {
        return res.status(404).json({
          message: "File missing, please re-upload.",
          code: "FILE_MISSING",
        });
      }
      const safeName = clinicalDocuments.sanitizeOriginalName(document.original_name);
      const mime = clinicalDocuments.ALLOWED_MIME.has(String(document.mime_type || "").toLowerCase())
        ? document.mime_type
        : "application/octet-stream";
      const inline =
        String(req.query.inline || "").toLowerCase() === "1" ||
        String(req.query.disposition || "").toLowerCase() === "inline";
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", mime);
      res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${safeName}"`);
      if (resolved.filePath) return res.sendFile(resolved.filePath);
      return res.send(resolved.buffer);
    } catch (error) {
      return sendOpenedError(res, error, "Unable to download the dental document.");
    }
  });

  router.post("/patients/:id/dental-documents", acceptUpload, (req, res) => handleUpload(req, res));
  router.post("/patients/:id/xrays", acceptUpload, (req, res) => handleUpload(req, res, { forceXray: true }));

  router.patch("/patients/:id/dental-documents/:documentId/retention", async (req, res) => {
    const recordId = parseRecordId(req, res);
    if (!recordId) return undefined;
    const action = String(req.body?.action || "").toLowerCase();
    if (action !== "retain" && action !== "delete") {
      return res.status(400).json({ message: "Choose retain or delete after the 5-year review." });
    }
    try {
      const opened = await openRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      const ownerSql = linkedUserId ? "user_id = $2" : "record_id = $2";
      const ownerValue = linkedUserId ? String(linkedUserId) : recordId;
      let current;
      try {
        current = await db.query(
          `SELECT *
           FROM patient_portal_documents
           WHERE id = $1 AND ${ownerSql} AND document_type = ANY($3::text[])
           LIMIT 1`,
          [req.params.documentId, ownerValue, clinicalDocuments.DENTAL_DOCUMENT_TYPES]
        );
      } catch (error) {
        if (error.code !== "42703") throw error;
        return res.status(503).json({
          message: "Document retention review is not available. Run npm run migrate:dental-document-retention.",
        });
      }
      const visible = filterDocuments(current.rows || [], opened);
      if (!visible.length) return res.status(404).json({ message: "Document not found." });
      const row = visible[0];
      const mapped = clinicalDocuments.mapDentalDocument(row);
      if (mapped.retentionStatus !== "pending_review" && mapped.retentionStatus !== "retained") {
        return res.status(409).json({
          message: "This document is not due for 5-year review yet.",
          document: mapped,
        });
      }
      if (action === "retain") {
        const updated = await db.query(
          `UPDATE patient_portal_documents
           SET retention_status = 'retained',
               retained_at = CURRENT_TIMESTAMP,
               retained_by = $1,
               retained_by_name = $2
           WHERE id = $3 AND ${ownerSql.replace("$2", "$4")}
           RETURNING *`,
          [String(opened.actor.id), opened.actor.name, req.params.documentId, ownerValue]
        );
        return res.json({
          message: "Document retained as part of the patient record.",
          document: clinicalDocuments.mapDentalDocument(updated.rows[0] || row),
          policy: clinicalDocuments.RETENTION_POLICY_NOTE,
        });
      }
      const stored = row.stored_name;
      await db.query(
        `DELETE FROM patient_portal_documents
         WHERE id = $1 AND ${ownerSql}`,
        [req.params.documentId, ownerValue]
      );
      const filePath = medicalDocuments.resolveStoredPath(uploadDirectory, stored);
      if (filePath && fs.existsSync(filePath)) fs.unlink(filePath, () => {});
      return res.json({
        message: "Document deleted after 5-year review.",
        policy: clinicalDocuments.RETENTION_POLICY_NOTE,
      });
    } catch (error) {
      return sendOpenedError(res, error, "Unable to update document retention.");
    }
  });

  router.post("/patients/:id/dental-documents/:documentId/replace", acceptUpload, async (req, res) => {
    const file = req.file || null;
    const recordId = parseRecordId(req, res);
    if (!recordId) {
      if (file?.path) fs.unlink(file.path, () => {});
      return undefined;
    }
    if (!file) return res.status(400).json({ message: "Choose a PDF, JPG, PNG, or WEBP file to replace this document." });
    try {
      const opened = await openRecord(req, recordId);
      const linkedUserId = opened.detail.record.linkedUserId;
      const ownerSql = linkedUserId ? "user_id = $2" : "record_id = $2";
      const ownerValue = linkedUserId ? String(linkedUserId) : recordId;
      const current = await db.query(
        `SELECT id, stored_name, original_name
         FROM patient_portal_documents
         WHERE id = $1 AND ${ownerSql} AND document_type = ANY($3::text[])
         LIMIT 1`,
        [req.params.documentId, ownerValue, clinicalDocuments.DENTAL_DOCUMENT_TYPES]
      );
      if (!current.rows.length) {
        fs.unlink(file.path, () => {});
        return res.status(404).json({ message: "Document not found." });
      }
      const originalName = clinicalDocuments.sanitizeOriginalName(file.originalname, current.rows[0].original_name);
      await db.query(
        `UPDATE patient_portal_documents
         SET stored_name = $1,
             original_name = $2,
             mime_type = $3,
             byte_size = $4,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 AND ${ownerSql}`,
        [file.filename, originalName, file.mimetype, file.size, req.params.documentId, ownerValue]
      ).catch(async (error) => {
        if (error.code !== "42703") throw error;
        await db.query(
          `UPDATE patient_portal_documents
           SET stored_name = $1, original_name = $2, mime_type = $3, byte_size = $4
           WHERE id = $5 AND ${ownerSql}`,
          [file.filename, originalName, file.mimetype, file.size, req.params.documentId, ownerValue]
        );
      });
      await rememberFromFile(db, {
        relativePath: `uploads/patient-portal/${file.filename}`,
        filePath: file.path,
      }).catch(() => {});
      return res.json({
        message: "Document file replaced. History and retention dates were kept.",
        document: {
          id: req.params.documentId,
          filename: originalName,
          name: originalName,
          mimeType: file.mimetype,
          size: file.size,
        },
      });
    } catch (error) {
      if (file?.path) fs.unlink(file.path, () => {});
      return sendOpenedError(res, error, "Unable to replace the document file.");
    }
  });

}


module.exports = { attachClinicalDocumentRoutes };
