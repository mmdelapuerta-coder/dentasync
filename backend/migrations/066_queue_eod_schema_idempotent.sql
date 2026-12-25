-- Idempotent production-safe end-of-day schema (final state of 062 + 063 + 064).
-- Safe to run on every Render boot. Do not re-apply 062's intermediate CHECK:
-- that CHECK omitted called/cancelled and fails once those statuses exist.
-- Apply: npm run migrate:queue-day-closure

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS closed_operating_date DATE;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS called_at TIMESTAMPTZ;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS closure_from_status TEXT;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS reviewed_by TEXT;

ALTER TABLE patient_portal_queue_entries
  ADD COLUMN IF NOT EXISTS review_outcome TEXT;

CREATE TABLE IF NOT EXISTS clinic_queue_day_closures (
  id BIGSERIAL PRIMARY KEY,
  branch_id BIGINT NOT NULL REFERENCES clinic_branches (id),
  operating_date DATE NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (branch_id, operating_date)
);

CREATE INDEX IF NOT EXISTS clinic_queue_day_closures_date_idx
  ON clinic_queue_day_closures (operating_date DESC, branch_id);

CREATE TABLE IF NOT EXISTS patient_portal_queue_status_events (
  id BIGSERIAL PRIMARY KEY,
  queue_entry_id BIGINT NOT NULL REFERENCES patient_portal_queue_entries (id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS patient_portal_queue_status_events_queue_idx
  ON patient_portal_queue_status_events (queue_entry_id, created_at DESC);

ALTER TABLE patient_portal_queue_entries
  DROP CONSTRAINT IF EXISTS patient_portal_queue_entries_status_check;

ALTER TABLE patient_portal_queue_entries
  ADD CONSTRAINT patient_portal_queue_entries_status_check
    CHECK (status IN (
      'checked_in',
      'waiting',
      'preparing',
      'called',
      'dentist',
      'completed',
      'cancelled',
      'no_show',
      'not_served',
      'needs_review'
    ));

DROP INDEX IF EXISTS patient_portal_queue_entries_active_appointment_uidx;

CREATE UNIQUE INDEX IF NOT EXISTS patient_portal_queue_entries_active_appointment_uidx
  ON patient_portal_queue_entries (appointment_id)
  WHERE appointment_id IS NOT NULL
    AND status NOT IN ('completed', 'cancelled', 'no_show', 'not_served', 'needs_review');

CREATE INDEX IF NOT EXISTS patient_portal_queue_entries_needs_review_idx
  ON patient_portal_queue_entries (branch_id, user_id, checked_in_at DESC)
  WHERE status = 'needs_review';

CREATE INDEX IF NOT EXISTS patient_portal_queue_entries_needs_review_open_idx
  ON patient_portal_queue_entries (branch_id, checked_in_at DESC)
  WHERE status = 'needs_review';

UPDATE patient_portal_queue_entries
SET called_at = COALESCE(called_at, updated_at)
WHERE called_at IS NULL
  AND status IN ('called', 'preparing', 'dentist', 'needs_review');
