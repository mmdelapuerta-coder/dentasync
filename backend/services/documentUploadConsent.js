"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeAdminAudit } = require("./adminAudit");

const CONSENT_VERSION = "v1.0";
const CONSENT_PURPOSE = "appointment_supporting_document_upload";
const MIGRATION_FILE = "068_patient_document_upload_consent.sql";
const MISSING_CONSENT_MESSAGE =
  "Authorize document upload before attaching supporting dental records. Booking can continue without files.";

async function applyDocumentUploadConsentSchema(db) {
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_FILE), "utf8"));
  return { file: MIGRATION_FILE };
}

function mapConsent(row) {
  if (!row) return null;
  return {
    id: row.id,
    patientId: row.patient_id,
    appointmentId: row.appointment_id == null ? null : Number(row.appointment_id),
    documentId: row.document_id || null,
    consentStatus: row.consent_status,
    consentedAt: row.consented_at,
    consentVersion: row.consent_version,
    purpose: row.purpose,
  };
}

function missingConsentError() {
  const error = new Error(MISSING_CONSENT_MESSAGE);
  error.status = 403;
  return error;
}

async function recordAcceptedConsent(db, { patientId, actor = {} } = {}) {
  const id = crypto.randomUUID();
  const result = await db.query(
    `INSERT INTO patient_document_upload_consents (
       id, patient_id, appointment_id, document_id, consent_status, consented_at, consent_version, purpose
     ) VALUES ($1, $2, NULL, NULL, 'accepted', CURRENT_TIMESTAMP, $3, $4)
     RETURNING id, patient_id, appointment_id, document_id, consent_status, consented_at, consent_version, purpose`,
    [id, String(patientId), CONSENT_VERSION, CONSENT_PURPOSE]
  );
  const consent = mapConsent(result.rows[0]);
  await writeAdminAudit(db, {
    actorId: actor.actorId || patientId,
    actorName: actor.actorName || "Patient",
    actorRole: actor.actorRole || "patient",
    action: "document_upload_consent_accepted",
    targetType: "document_upload_consent",
    targetId: consent.id,
    targetLabel: CONSENT_PURPOSE,
    result: "success",
    detail: `Patient accepted ${CONSENT_VERSION} consent for optional appointment supporting-document upload. This is not consent to undergo treatment.`,
  });
  return consent;
}

async function requireAcceptedConsent(db, { patientId, consentId } = {}) {
  const id = String(consentId || "").trim();
  if (!id) {
    throw missingConsentError();
  }
  let result;
  try {
    result = await db.query(
      `SELECT id, patient_id, appointment_id, document_id, consent_status, consented_at, consent_version, purpose
       FROM patient_document_upload_consents
       WHERE id = $1
         AND patient_id = $2
         AND consent_status = 'accepted'
         AND consent_version = $3
         AND purpose = $4
       LIMIT 1`,
      [id, String(patientId), CONSENT_VERSION, CONSENT_PURPOSE]
    );
  } catch (error) {
    if (error?.code === "42P01") throw missingConsentError();
    throw error;
  }
  if (!result.rows.length) {
    throw missingConsentError();
  }
  return mapConsent(result.rows[0]);
}

async function attachDocumentToConsent(db, { patientId, consentId, documentId } = {}) {
  if (!consentId || !documentId) return null;
  try {
    const result = await db.query(
      `UPDATE patient_document_upload_consents
       SET document_id = COALESCE(document_id, $2)
       WHERE id = $1
         AND patient_id = $3
       RETURNING id, patient_id, appointment_id, document_id, consent_status, consented_at, consent_version, purpose`,
      [String(consentId), String(documentId), String(patientId)]
    );
    return mapConsent(result.rows[0]);
  } catch (error) {
    if (error?.code === "42P01") return null;
    throw error;
  }
}

async function linkConsentToAppointment(db, { patientId, appointmentId, consentId = null, documentId = null } = {}) {
  if (!appointmentId) return null;
  const params = [appointmentId, documentId || null, String(patientId), CONSENT_PURPOSE];
  let sql = `
    UPDATE patient_document_upload_consents
    SET appointment_id = $1,
        document_id = COALESCE($2, document_id)
    WHERE patient_id = $3
      AND purpose = $4
      AND appointment_id IS NULL
  `;
  if (consentId) {
    sql += ` AND id = $5`;
    params.push(String(consentId));
  }
  sql += ` RETURNING id, patient_id, appointment_id, document_id, consent_status, consented_at, consent_version, purpose`;
  try {
    const result = await db.query(sql, params);
    return mapConsent(result.rows[0]);
  } catch (error) {
    if (error?.code === "42P01") return null;
    throw error;
  }
}

module.exports = {
  CONSENT_VERSION,
  CONSENT_PURPOSE,
  MISSING_CONSENT_MESSAGE,
  applyDocumentUploadConsentSchema,
  mapConsent,
  recordAcceptedConsent,
  requireAcceptedConsent,
  attachDocumentToConsent,
  linkConsentToAppointment,
};
