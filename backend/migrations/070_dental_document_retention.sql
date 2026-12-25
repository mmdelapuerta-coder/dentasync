ALTER TABLE patient_portal_documents
  ADD COLUMN IF NOT EXISTS uploaded_by_role TEXT,
  ADD COLUMN IF NOT EXISTS uploaded_by TEXT,
  ADD COLUMN IF NOT EXISTS retention_review_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retention_status TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS retained_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retained_by TEXT,
  ADD COLUMN IF NOT EXISTS retained_by_name TEXT;

UPDATE patient_portal_documents
SET retention_review_at = COALESCE(created_at, CURRENT_TIMESTAMP) + INTERVAL '5 years'
WHERE retention_review_at IS NULL;

UPDATE patient_portal_documents
SET retention_status = 'active'
WHERE retention_status IS NULL OR BTRIM(retention_status) = '';

UPDATE patient_portal_documents
SET retention_status = 'pending_review'
WHERE LOWER(COALESCE(retention_status, 'active')) = 'active'
  AND retention_review_at IS NOT NULL
  AND retention_review_at <= CURRENT_TIMESTAMP;

UPDATE patient_portal_documents
SET uploaded_by_role = 'patient'
WHERE uploaded_by_role IS NULL
  AND document_type = 'medical_document';

UPDATE patient_portal_documents
SET uploaded_by_role = 'clinic'
WHERE uploaded_by_role IS NULL;
