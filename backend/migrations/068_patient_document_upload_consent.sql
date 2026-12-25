-- Idempotent consent records for optional appointment supporting-document uploads.
-- Safe to run on every boot. Does not grant consent for dental procedures or treatment.

CREATE TABLE IF NOT EXISTS patient_document_upload_consents (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  appointment_id BIGINT,
  document_id TEXT,
  consent_status TEXT NOT NULL,
  consented_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  consent_version TEXT NOT NULL,
  purpose TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'patient_document_upload_consents_status_check'
  ) THEN
    ALTER TABLE patient_document_upload_consents
      ADD CONSTRAINT patient_document_upload_consents_status_check
      CHECK (consent_status = 'accepted');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS patient_document_upload_consents_patient_idx
  ON patient_document_upload_consents (patient_id, purpose, consented_at DESC);

CREATE INDEX IF NOT EXISTS patient_document_upload_consents_appointment_idx
  ON patient_document_upload_consents (appointment_id)
  WHERE appointment_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'patient_document_upload_consents_appointment_fk'
  ) THEN
    ALTER TABLE patient_document_upload_consents
      ADD CONSTRAINT patient_document_upload_consents_appointment_fk
      FOREIGN KEY (appointment_id)
      REFERENCES patient_portal_appointments (id)
      ON DELETE SET NULL;
  END IF;
END $$;
