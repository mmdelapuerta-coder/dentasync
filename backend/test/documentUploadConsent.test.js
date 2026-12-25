"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const documentUploadConsent = require("../services/documentUploadConsent");

test("missing consent id is a closed 403, not an upload success", () => {
  return documentUploadConsent
    .requireAcceptedConsent(
      {
        async query() {
          return { rows: [] };
        },
      },
      { patientId: "patient-1" }
    )
    .then(() => {
      throw new Error("expected rejection");
    })
    .catch((error) => {
      assert.equal(error.status, 403);
      assert.match(error.message, /Authorize document upload/);
    });
});

test("accepted consent mapping keeps version, purpose, and patient", () => {
  const mapped = documentUploadConsent.mapConsent({
    id: "c1",
    patient_id: "patient-1",
    appointment_id: 12,
    document_id: "doc-1",
    consent_status: "accepted",
    consented_at: "2026-12-25T08:00:00.000Z",
    consent_version: "v1.0",
    purpose: "appointment_supporting_document_upload",
  });
  assert.equal(mapped.patientId, "patient-1");
  assert.equal(mapped.appointmentId, 12);
  assert.equal(mapped.consentStatus, "accepted");
  assert.equal(mapped.consentVersion, documentUploadConsent.CONSENT_VERSION);
  assert.equal(mapped.purpose, documentUploadConsent.CONSENT_PURPOSE);
});
