"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const medicalDocuments = require("./medicalDocuments");

const MIGRATION_FILE = "070_dental_document_retention.sql";
const RETENTION_YEARS = 5;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const DENTAL_DOCUMENT_TYPES = ["medical_document", "xray", "clinic_document"];
const RETENTION_POLICY_NOTE =
  "Documents are kept as part of the patient's record for 5 years and are subject to review after 5 years to remain or be deleted.";

const CLINIC_DOCUMENT_CATEGORIES = [
  { id: "xray", label: "X-Ray", documentType: "xray" },
  { id: "medical_clearance", label: "Medical Clearance", documentType: "clinic_document" },
  { id: "prescription", label: "Prescription", documentType: "clinic_document" },
  { id: "lab_result", label: "Lab Result", documentType: "clinic_document" },
  { id: "referral", label: "Referral Letter", documentType: "clinic_document" },
  { id: "supporting", label: "Supporting Document", documentType: "clinic_document" },
];

function addYears(value, years) {
  const date = new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) {
    const fallback = new Date();
    fallback.setUTCFullYear(fallback.getUTCFullYear() + years);
    return fallback;
  }
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return date;
}

async function applyDentalDocumentRetentionSchema(db) {
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_FILE), "utf8"));
  return { file: MIGRATION_FILE };
}

function resolveClinicCategory(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return CLINIC_DOCUMENT_CATEGORIES.find((item) => item.id === "supporting");
  const matched = CLINIC_DOCUMENT_CATEGORIES.find(
    (item) => item.id === raw || item.label.toLowerCase() === raw
  );
  if (matched) return matched;
  const medical = medicalDocuments.resolveDocumentType(value);
  if (medical?.id === "dental_xray") return CLINIC_DOCUMENT_CATEGORIES[0];
  if (medical?.id === "medical_clearance") return CLINIC_DOCUMENT_CATEGORIES[1];
  if (medical?.id === "referral") return CLINIC_DOCUMENT_CATEGORIES[4];
  return { id: "supporting", label: medical?.label || String(value).trim() || "Supporting Document", documentType: "clinic_document" };
}

function categoryLabel(row) {
  if (row.document_type === "xray" || String(row.category || "").toLowerCase() === "xray") {
    return "X-Ray";
  }
  const fromClinic = CLINIC_DOCUMENT_CATEGORIES.find(
    (item) => item.id === String(row.category || "").toLowerCase() || item.label === row.category
  );
  if (fromClinic) return fromClinic.label;
  return medicalDocuments.displayDocumentCategory(row.category) || "Supporting Document";
}

function inferSource(row) {
  const role = String(row.uploaded_by_role || "").toLowerCase();
  if (role === "patient" || row.document_type === "medical_document") {
    return { source: "patient_booking", sourceBadge: "Uploaded by Patient (Booking)" };
  }
  if (role === "dentist") {
    return { source: "clinic", sourceBadge: "Uploaded by Clinic (Dentist)" };
  }
  if (role === "staff" || role === "clinic" || row.document_type === "xray" || row.document_type === "clinic_document") {
    return { source: "clinic", sourceBadge: role === "staff" ? "Uploaded by Clinic (Staff)" : "Uploaded by Clinic" };
  }
  return { source: "clinic", sourceBadge: "Uploaded by Clinic" };
}

function retentionFor(row, now = new Date()) {
  const uploadedAt = row.created_at || now;
  const reviewAt = row.retention_review_at ? new Date(row.retention_review_at) : addYears(uploadedAt, RETENTION_YEARS);
  const stored = String(row.retention_status || "active").toLowerCase();
  if (stored === "retained") {
    return {
      retentionStatus: "retained",
      retentionLabel: "Retained after 5-year review",
      retentionReviewAt: reviewAt.toISOString(),
    };
  }
  if (!Number.isNaN(reviewAt.getTime()) && reviewAt <= now) {
    return {
      retentionStatus: "pending_review",
      retentionLabel: "Due for 5-Year Review",
      retentionReviewAt: reviewAt.toISOString(),
    };
  }
  return {
    retentionStatus: "active",
    retentionLabel: "Active",
    retentionReviewAt: reviewAt.toISOString(),
  };
}

function mapDentalDocument(row) {
  if (!row) return null;
  const source = inferSource(row);
  const retention = retentionFor(row);
  const category = categoryLabel(row);
  return {
    id: row.id,
    name: row.original_name,
    filename: row.original_name,
    mimeType: row.mime_type,
    size: Number(row.byte_size) || 0,
    uploadedAt: row.created_at,
    documentType: row.document_type || null,
    category,
    notes: row.notes || null,
    status: row.status || "uploaded",
    reviewedAt: row.reviewed_at || null,
    reviewedByName: row.reviewed_by_name || null,
    appointmentId: row.appointment_id || null,
    appointmentStatus: row.appointment_status || null,
    appointment: row.service_name
      ? {
          id: row.appointment_id,
          service: row.service_name,
          date: row.appointment_date,
          time: row.appointment_time,
          status: row.appointment_status || null,
        }
      : null,
    ...source,
    ...retention,
  };
}

function listSelectSql(includeRetention) {
  const extra = includeRetention
    ? `,
             document.uploaded_by_role,
             document.retention_review_at,
             document.retention_status,
             document.notes`
    : "";
  return `SELECT
             document.id,
             document.original_name,
             document.mime_type,
             document.byte_size,
             document.created_at,
             document.document_type,
             document.originating_branch_id,
             document.category,
             document.status,
             document.reviewed_at,
             document.reviewed_by_name,
             document.appointment_id,
             appointment.service_name,
             appointment.appointment_date,
             appointment.appointment_time,
             appointment.status AS appointment_status${extra}
           FROM patient_portal_documents AS document
           LEFT JOIN patient_portal_appointments AS appointment
             ON appointment.id = document.appointment_id
           WHERE document.user_id = $1
             AND document.document_type = ANY($2::text[])
           ORDER BY document.created_at DESC`;
}

async function listDentalDocuments(db, userId) {
  const params = [String(userId), DENTAL_DOCUMENT_TYPES];
  try {
    return await db.query(listSelectSql(true), params);
  } catch (error) {
    if (error.code !== "42703") throw error;
    try {
      return await db.query(listSelectSql(false), params);
    } catch (inner) {
      if (inner.code !== "42703") throw inner;
      try {
        return await db.query(
          `SELECT id, original_name, mime_type, byte_size, created_at, document_type, originating_branch_id
           FROM patient_portal_documents
           WHERE user_id = $1
             AND document_type = ANY($2::text[])
           ORDER BY created_at DESC`,
          params
        );
      } catch (legacy) {
        if (legacy.code !== "42703") throw legacy;
        return db.query(
          `SELECT id, original_name, mime_type, byte_size, created_at, document_type
           FROM patient_portal_documents
           WHERE user_id = $1
             AND document_type = ANY($2::text[])
           ORDER BY created_at DESC`,
          params
        );
      }
    }
  }
}

async function insertClinicDocument(db, {
  id,
  userId,
  documentType,
  originalName,
  storedName,
  mimeType,
  byteSize,
  category,
  notes,
  originatingBranchId,
  uploadedByRole,
  uploadedBy,
}) {
  const reviewAt = addYears(new Date(), RETENTION_YEARS);
  try {
    await db.query(
      `INSERT INTO patient_portal_documents (
         id, user_id, document_type, original_name, stored_name, mime_type, byte_size,
         category, notes, originating_branch_id, uploaded_by_role, uploaded_by,
         retention_review_at, retention_status, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'active', 'uploaded')`,
      [
        id,
        String(userId),
        documentType,
        originalName,
        storedName,
        mimeType,
        byteSize,
        category || null,
        notes || null,
        originatingBranchId || null,
        uploadedByRole || null,
        uploadedBy || null,
        reviewAt.toISOString(),
      ]
    );
    return { retentionReviewAt: reviewAt.toISOString(), retentionStatus: "active" };
  } catch (error) {
    if (error.code !== "42703") throw error;
    await db.query(
      `INSERT INTO patient_portal_documents (
         id, user_id, document_type, original_name, stored_name, mime_type, byte_size
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, String(userId), documentType, originalName, storedName, mimeType, byteSize]
    );
    return { retentionReviewAt: reviewAt.toISOString(), retentionStatus: "active" };
  }
}

function newDocumentId() {
  return crypto.randomUUID();
}

function sanitizeOriginalName(name, fallback = "dental-document") {
  return String(name || fallback).replace(/[\r\n"]/g, "").slice(0, 200) || fallback;
}

function sanitizeNotes(value) {
  const raw = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  return raw || null;
}

module.exports = {
  MIGRATION_FILE,
  RETENTION_YEARS,
  MAX_UPLOAD_BYTES,
  ALLOWED_MIME,
  DENTAL_DOCUMENT_TYPES,
  RETENTION_POLICY_NOTE,
  CLINIC_DOCUMENT_CATEGORIES,
  applyDentalDocumentRetentionSchema,
  addYears,
  resolveClinicCategory,
  mapDentalDocument,
  retentionFor,
  listDentalDocuments,
  insertClinicDocument,
  newDocumentId,
  sanitizeOriginalName,
  sanitizeNotes,
};
