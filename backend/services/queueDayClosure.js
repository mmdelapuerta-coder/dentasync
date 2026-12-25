"use strict";

const fs = require("fs");
const path = require("path");
const clinicSchedule = require("./clinicSchedule");
const { writeAdminAudit } = require("./adminAudit");
const lifecycle = require("./appointmentLifecycle");
const clinicalPatients = require("./clinicalPatients");
const { recordQueueStatusEvent } = require("./queueStatusHistory");

const LOOKBACK_DAYS = 14;
const ADVISORY_LOCK_NS = 87201401;

function shouldApplyHistoricalQueueBackfillOnBoot(env = process.env) {
  const raw = String(env.QUEUE_EOD_HISTORICAL_BACKFILL || "").trim().toLowerCase();
  if (["0", "false", "no", "skip", "off"].includes(raw)) return false;
  if (["1", "true", "yes", "apply", "on"].includes(raw)) return true;
  return (
    String(env.DENTASYNC_PRODUCTION || "").toLowerCase() === "true" ||
    String(env.NODE_ENV || "").toLowerCase() === "production"
  );
}
const SYSTEM_ACTOR = {
  actorId: "system",
  actorName: "Queue day closure",
  actorRole: "system",
};
const END_OF_DAY_CANCEL_REASON = "end_of_clinic_day_unprocessed";
const END_OF_DAY_CANCEL_NOTE = "Cancelled at end of clinic day—visit not processed";
const DENTIST_REVIEW_CANCEL_REASON = "dentist_end_of_day_review";
const CLOSABLE = "('checked_in', 'waiting', 'preparing', 'called', 'dentist')";

function addDaysYmd(ymd, days) {
  const [year, month, day] = String(ymd).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function clinicClockHm(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: process.env.CLINIC_TIMEZONE || "Asia/Manila",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = parts.find((part) => part.type === "hour")?.value || "00";
  const minute = parts.find((part) => part.type === "minute")?.value || "00";
  return `${hour}:${minute}`;
}

function isClosingDue(isoDate, hours, now = new Date()) {
  const today = clinicSchedule.clinicTodayYmd(now);
  if (!isoDate || isoDate > today) return false;
  if (isoDate < today) return true;
  const hour = Number.parseInt(clinicClockHm(now).slice(0, 2), 10);
  return Number.isFinite(hour) && hour >= lifecycle.AUTO_CANCEL_HOUR;
}

async function applyQueueDayClosureSchema(db) {
  const file = "066_queue_eod_schema_idempotent.sql";
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", file), "utf8"));
  return { file };
}

async function listCloseableBranches(db) {
  try {
    const result = await db.query(
      `SELECT id FROM clinic_branches WHERE LOWER(COALESCE(status, 'active')) = 'active' ORDER BY id`
    );
    return result.rows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  } catch (error) {
    if (error?.code === "42P01") return [];
    throw error;
  }
}

async function withSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    } catch {
      // ignore
    }
    throw error;
  }
}

async function cancelLinkedAppointments(client, { appointmentIds, reason, note, cancelledBy = "system" }) {
  const ids = [...new Set((appointmentIds || []).map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return 0;
  try {
    return await withSavepoint(client, "eod_cancel_appt_full", async () => {
      const updated = await client.query(
        `UPDATE patient_portal_appointments AS appointment
         SET status = 'cancelled',
             cancellation_reason = $2,
             cancelled_at = CURRENT_TIMESTAMP,
             cancelled_by = $3,
             notes = LEFT(CONCAT_WS(E'\\n', NULLIF(appointment.notes, ''), $4::text), 1200),
             updated_at = CURRENT_TIMESTAMP
         WHERE appointment.id = ANY($1::bigint[])
           AND appointment.status IN ('pending', 'confirmed', 'checked_in')
         RETURNING id`,
        [ids, reason, cancelledBy, note]
      );
      return updated.rowCount;
    });
  } catch (error) {
    if (error?.code !== "42703") throw error;
    const updated = await client.query(
      `UPDATE patient_portal_appointments
       SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($1::bigint[])
         AND status IN ('pending', 'confirmed', 'checked_in')
       RETURNING id`,
      [ids]
    );
    return updated.rowCount;
  }
}

async function closeBranchOperatingDate(client, { branchId, operatingDate, now = new Date() }) {
  const tz = process.env.CLINIC_TIMEZONE || "Asia/Manila";
  await client.query(
    `INSERT INTO clinic_queue_day_closures (branch_id, operating_date, closed_at, updated_count)
     VALUES ($1, $2::date, CURRENT_TIMESTAMP, 0)
     ON CONFLICT (branch_id, operating_date) DO NOTHING`,
    [branchId, operatingDate]
  );

  const updated = await client.query(
    `WITH closing AS (
       SELECT id, status AS previous_status, token, user_id, appointment_id, called_at, serving_started_at
       FROM patient_portal_queue_entries
       WHERE branch_id = $1
         AND (checked_in_at AT TIME ZONE $2)::date = $3::date
         AND status IN ${CLOSABLE}
       FOR UPDATE
     )
     UPDATE patient_portal_queue_entries AS queue
     SET status = CASE
           WHEN closing.previous_status = 'dentist'
             OR closing.serving_started_at IS NOT NULL
           THEN 'needs_review'
           WHEN closing.previous_status IN ('checked_in', 'waiting', 'preparing', 'called') THEN 'cancelled'
           ELSE queue.status
         END,
         closure_from_status = COALESCE(queue.closure_from_status, closing.previous_status),
         closed_at = COALESCE(queue.closed_at, CURRENT_TIMESTAMP),
         closed_operating_date = $3::date,
         updated_at = CURRENT_TIMESTAMP
     FROM closing
     WHERE queue.id = closing.id
       AND queue.status IN ${CLOSABLE}
     RETURNING queue.id, queue.token, queue.status, queue.appointment_id, closing.previous_status, queue.user_id`,
    [branchId, tz, operatingDate]
  );

  const leftoverCalled = await client.query(
    `UPDATE patient_portal_queue_entries AS queue
     SET status = 'cancelled',
         review_outcome = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE queue.branch_id = $1
       AND queue.closed_operating_date = $2::date
       AND queue.status = 'needs_review'
       AND queue.reviewed_at IS NULL
       AND queue.serving_started_at IS NULL
       AND COALESCE(queue.closure_from_status, '') IN ('checked_in', 'waiting', 'preparing', 'called')
     RETURNING queue.id, queue.token, queue.status, queue.appointment_id, queue.closure_from_status AS previous_status, queue.user_id`,
    [branchId, operatingDate]
  );

  const closedRows = [...updated.rows, ...leftoverCalled.rows];
  const cancelledAppointmentIds = closedRows
    .filter((row) => row.status === "cancelled" && row.appointment_id)
    .map((row) => row.appointment_id);
  await cancelLinkedAppointments(client, {
    appointmentIds: cancelledAppointmentIds,
    reason: END_OF_DAY_CANCEL_REASON,
    note: END_OF_DAY_CANCEL_NOTE,
    cancelledBy: "system",
  });

  if (closedRows.length) {
    await client.query(
      `UPDATE clinic_queue_day_closures
       SET updated_count = updated_count + $3,
           closed_at = CURRENT_TIMESTAMP
       WHERE branch_id = $1
         AND operating_date = $2::date`,
      [branchId, operatingDate, closedRows.length]
    );
  }

  for (const row of closedRows) {
    const fromStatus = row.previous_status;
    const detail =
      row.status === "cancelled"
        ? `Automatic 6:00 PM Asia/Manila end-of-day cancel on ${operatingDate}. Status ${fromStatus} → cancelled. ${END_OF_DAY_CANCEL_NOTE}. Check-in timestamp unchanged.`
        : `Automatic 6:00 PM Asia/Manila end-of-day review on ${operatingDate}. Status ${fromStatus} → ${row.status}. In Treatment encounters need dentist review. Check-in timestamp unchanged.`;
    await writeAdminAudit(client, {
      ...SYSTEM_ACTOR,
      action: "queue_day_closure",
      targetType: "queue_entry",
      targetId: String(row.id),
      targetLabel: row.token || `queue-${row.id}`,
      result: "success",
      detail,
    });
  }

  return {
    branchId,
    operatingDate,
    updated: closedRows.length,
    ids: closedRows.map((row) => Number(row.id)),
    dueAt: now.toISOString(),
  };
}

async function closeDueQueueDays(db, now = new Date(), { lookbackDays = LOOKBACK_DAYS } = {}) {
  const branches = await listCloseableBranches(db);
  if (!branches.length) return { skipped: true, reason: "no_branches", closed: 0 };

  const today = clinicSchedule.clinicTodayYmd(now);
  const start = addDaysYmd(today, -Math.max(1, lookbackDays));
  const dates = [];
  for (let cursor = start; cursor <= today; cursor = addDaysYmd(cursor, 1)) {
    dates.push(cursor);
  }

  const results = [];
  for (const branchId of branches) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [ADVISORY_LOCK_NS, branchId]);
      for (const operatingDate of dates) {
        if (!isClosingDue(operatingDate, null, now)) continue;
        results.push(await closeBranchOperatingDate(client, { branchId, operatingDate, now }));
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    skipped: false,
    closed: results.reduce((sum, row) => sum + row.updated, 0),
    results,
  };
}

const HISTORICAL_OPEN_SQL = `
  SELECT
    queue.id,
    queue.token,
    queue.status,
    queue.branch_id,
    queue.appointment_id,
    queue.serving_started_at,
    ((queue.checked_in_at AT TIME ZONE $1)::date)::text AS visit_date,
    CASE
      WHEN queue.status = 'dentist' OR queue.serving_started_at IS NOT NULL THEN 'needs_review'
      WHEN queue.status IN ('checked_in', 'waiting', 'preparing', 'called') THEN 'cancelled'
      ELSE NULL
    END AS proposed_status
  FROM patient_portal_queue_entries AS queue
  WHERE queue.status IN ('checked_in', 'waiting', 'preparing', 'called', 'dentist')
    AND (queue.checked_in_at AT TIME ZONE $1)::date < $2::date
  ORDER BY visit_date, queue.id
`;

function summarizeHistoricalPreview(rows) {
  const byStatus = {};
  const byProposed = { cancelled: 0, needs_review: 0 };
  for (const row of rows) {
    const status = String(row.status || "");
    byStatus[status] = (byStatus[status] || 0) + 1;
    const proposed = String(row.proposed_status || "");
    if (proposed === "cancelled" || proposed === "needs_review") {
      byProposed[proposed] += 1;
    }
  }
  return {
    eligibleOpen: rows.length,
    byCurrentStatus: byStatus,
    proposedCancel: byProposed.cancelled,
    proposedNeedsReview: byProposed.needs_review,
  };
}

async function previewHistoricalOpenQueue(db, now = new Date()) {
  const tz = process.env.CLINIC_TIMEZONE || "Asia/Manila";
  const today = clinicSchedule.clinicTodayYmd(now);
  const result = await db.query(HISTORICAL_OPEN_SQL, [tz, today]);
  return {
    today,
    timezone: tz,
    lookbackDaysUnchanged: LOOKBACK_DAYS,
    rows: result.rows,
    ...summarizeHistoricalPreview(result.rows),
  };
}

async function backfillHistoricalQueueDays(db, now = new Date(), { dryRun = true } = {}) {
  const preview = await previewHistoricalOpenQueue(db, now);
  if (dryRun) {
    return { dryRun: true, closed: 0, results: [], ...preview };
  }

  const dates = [...new Set(preview.rows.map((row) => String(row.visit_date).slice(0, 10)))].sort();
  const branches = await listCloseableBranches(db);
  const results = [];
  for (const branchId of branches) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [ADVISORY_LOCK_NS, branchId]);
      for (const operatingDate of dates) {
        results.push(await closeBranchOperatingDate(client, { branchId, operatingDate, now }));
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }

  const after = await previewHistoricalOpenQueue(db, now);
  return {
    dryRun: false,
    closed: results.reduce((sum, row) => sum + row.updated, 0),
    results,
    before: summarizeHistoricalPreview(preview.rows),
    remainingOpen: after.eligibleOpen,
    today: preview.today,
    timezone: preview.timezone,
    lookbackDaysUnchanged: LOOKBACK_DAYS,
  };
}

function reviewOutcomeStatus(outcome) {
  const key = String(outcome || "").toLowerCase();
  if (key === "completed" || key === "complete") return "completed";
  if (key === "cancelled" || key === "cancel" || key === "not_served") return "cancelled";
  return null;
}

async function completeLinkedAppointment(client, appointmentId) {
  if (!appointmentId) return;
  try {
    await withSavepoint(client, "eod_complete_appt", async () => {
      await client.query(
        `UPDATE patient_portal_appointments
         SET status = 'completed', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND status IN ('pending', 'confirmed', 'checked_in', 'cancelled')`,
        [appointmentId]
      );
    });
  } catch (error) {
    if (error?.code !== "42703") throw error;
    await client.query(
      `UPDATE patient_portal_appointments SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [appointmentId]
    );
  }
}

async function finalizeNeedsReviewVisit(
  db,
  { queueId, patientUserId, branchId = null, outcome, reason = null, actor = {} } = {}
) {
  const nextStatus = reviewOutcomeStatus(outcome);
  if (!nextStatus) {
    const error = new Error("Choose Complete visit or Cancel visit after reviewing this encounter.");
    error.status = 400;
    throw error;
  }
  const cancelReason = String(reason || "").trim().slice(0, 500);
  if (nextStatus === "cancelled" && cancelReason.length < 3) {
    const error = new Error("A cancellation reason is required.");
    error.status = 400;
    throw error;
  }
  if (!queueId || !patientUserId) {
    const error = new Error("A valid visit is required.");
    error.status = 400;
    throw error;
  }

  const client = await db.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const current = await client.query(
      `SELECT id, user_id, appointment_id, token, status, branch_id, checked_in_at, reviewed_at, reviewed_by
       FROM patient_portal_queue_entries
       WHERE id = $1
       FOR UPDATE`,
      [queueId]
    );
    const row = current.rows[0];
    if (!row) {
      const error = new Error("Queue visit not found.");
      error.status = 404;
      throw error;
    }
    if (String(row.user_id) !== String(patientUserId)) {
      const error = new Error("This visit does not belong to the selected patient.");
      error.status = 409;
      throw error;
    }
    if (branchId != null && branchId !== "" && String(row.branch_id) !== String(branchId)) {
      const error = new Error("This visit is outside the dentist's active branch.");
      error.status = 403;
      throw error;
    }
    if (String(row.status) !== "needs_review") {
      const error = new Error("This visit is no longer waiting for dentist review.");
      error.status = 409;
      throw error;
    }
    if (row.reviewed_at || row.reviewed_by) {
      const error = new Error("This visit has already been finalized.");
      error.status = 409;
      throw error;
    }

    if (nextStatus === "completed") {
      const treatments = await clinicalPatients.listTreatmentsForVisit(db, {
        queueEntryId: queueId,
        appointmentId: row.appointment_id || null,
      });
      const documented = (treatments || []).some((item) => {
        const status = String(item.status || "").toLowerCase();
        return status && status !== "cancelled";
      });
      if (!documented) {
        const error = new Error(
          "Add or verify treatment documentation before completing this visit. Do not invent procedure details."
        );
        error.status = 400;
        throw error;
      }
    }

    if (row.appointment_id && actor.actorId) {
      const appointment = await client.query(
        `SELECT dentist_id FROM patient_portal_appointments WHERE id = $1`,
        [row.appointment_id]
      );
      const assigned = appointment.rows[0]?.dentist_id;
      if (assigned) {
        let allowed = String(assigned) === String(actor.actorId);
        if (!allowed) {
          try {
            const profile = await client.query(
              `SELECT catalog_dentist_id FROM admin_portal_dentist_profiles WHERE user_id = $1`,
              [String(actor.actorId)]
            );
            allowed = String(profile.rows[0]?.catalog_dentist_id || "") === String(assigned);
          } catch (profileError) {
            if (profileError.code !== "42P01" && profileError.code !== "42703") throw profileError;
          }
        }
        if (!allowed) {
          const error = new Error("Only the assigned dentist can complete or cancel this end-of-day review.");
          error.status = 403;
          throw error;
        }
      }
    }

    const updated = await client.query(
      `UPDATE patient_portal_queue_entries
       SET status = $1,
           reviewed_at = CURRENT_TIMESTAMP,
           reviewed_by = COALESCE($3, reviewed_by),
           review_outcome = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
         AND status = 'needs_review'
         AND reviewed_at IS NULL
       RETURNING id, token, status, checked_in_at, reviewed_at, reviewed_by, review_outcome, appointment_id, branch_id`,
      [nextStatus, queueId, actor.actorId ? String(actor.actorId) : null]
    );
    if (!updated.rowCount) {
      const error = new Error("This visit is no longer waiting for dentist review.");
      error.status = 409;
      throw error;
    }

    if (row.appointment_id && nextStatus === "completed") {
      await completeLinkedAppointment(client, row.appointment_id);
    }
    if (row.appointment_id && nextStatus === "cancelled") {
      await cancelLinkedAppointments(client, {
        appointmentIds: [row.appointment_id],
        reason: DENTIST_REVIEW_CANCEL_REASON,
        note: cancelReason,
        cancelledBy: actor.actorId || "dentist",
      });
    }

    const saved = updated.rows[0];
    await recordQueueStatusEvent(client, {
      queueEntryId: saved.id,
      fromStatus: "needs_review",
      toStatus: nextStatus,
      actorId: actor.actorId,
      actorRole: actor.actorRole || "dentist",
    });
    await writeAdminAudit(client, {
      actorId: actor.actorId || null,
      actorName: actor.actorName || null,
      actorRole: actor.actorRole || "dentist",
      action: "queue_visit_review",
      targetType: "queue_entry",
      targetId: String(saved.id),
      targetLabel: saved.token || `queue-${saved.id}`,
      result: "success",
      detail:
        nextStatus === "completed"
          ? `Dentist review needs_review → completed. Original check-in, treatments, notes, and prescriptions preserved.`
          : `Dentist review needs_review → cancelled. Reason: ${cancelReason}. Treatments, notes, prescriptions, and audit history were kept.`,
    });
    await client.query("COMMIT");
    transactionOpen = false;
    return saved;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

function createQueueDayClosureJob({ db, intervalMs = 60 * 1000 } = {}) {
  let timer = null;
  let running = false;

  async function runOnce(now = new Date()) {
    if (running) return { skipped: true, closed: 0, reason: "in_progress" };
    running = true;
    try {
      return await closeDueQueueDays(db, now);
    } catch (error) {
      console.error("Queue day closure job failed:", error.message);
      return { error: error.message, closed: 0 };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    setTimeout(() => {
      runOnce().then((result) => {
        if (!result?.skipped && result?.closed) {
          console.log(`Queue day closure updated ${result.closed} visit(s).`);
        }
      });
    }, 25_000);
    timer = setInterval(() => {
      runOnce().catch((error) => console.error("Queue day closure interval error:", error.message));
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { runOnce, start, stop, closeDueQueueDays };
}

module.exports = {
  LOOKBACK_DAYS,
  END_OF_DAY_CANCEL_REASON,
  END_OF_DAY_CANCEL_NOTE,
  DENTIST_REVIEW_CANCEL_REASON,
  addDaysYmd,
  clinicClockHm,
  isClosingDue,
  applyQueueDayClosureSchema,
  shouldApplyHistoricalQueueBackfillOnBoot,
  closeDueQueueDays,
  closeBranchOperatingDate,
  previewHistoricalOpenQueue,
  backfillHistoricalQueueDays,
  finalizeNeedsReviewVisit,
  createQueueDayClosureJob,
};
