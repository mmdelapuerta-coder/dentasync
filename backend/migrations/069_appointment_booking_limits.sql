ALTER TABLE patient_portal_appointments
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_by_role TEXT;

CREATE INDEX IF NOT EXISTS patient_portal_appointments_active_patient_idx
  ON patient_portal_appointments (user_id)
  WHERE LOWER(COALESCE(status, 'pending')) NOT IN ('completed', 'cancelled', 'rescheduled', 'no_show', 'not_served');

CREATE INDEX IF NOT EXISTS patient_portal_appointments_patient_cancel_idx
  ON patient_portal_appointments (user_id)
  WHERE status = 'cancelled'
    AND (
      LOWER(COALESCE(cancelled_by_role, '')) = 'patient'
      OR cancellation_reason = 'patient_cancelled'
    );

CREATE INDEX IF NOT EXISTS patient_portal_appointments_slot_capacity_idx
  ON patient_portal_appointments (branch_id, appointment_date, appointment_time)
  WHERE appointment_time IS NOT NULL
    AND LOWER(COALESCE(status, 'pending')) NOT IN ('cancelled', 'no_show', 'rescheduled');
