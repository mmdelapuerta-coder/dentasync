"use strict";

// One-time catch-up for open queue tickets older than the recurring 14-day EOD window.
// Default is --dry-run (no writes). Pass --apply to close tickets.
// Recurring LOOKBACK_DAYS stays 14.

const db = require("../db");
const { backfillHistoricalQueueDays, LOOKBACK_DAYS } = require("../services/queueDayClosure");

function printPreview(result) {
  const counts = result.dryRun
    ? result
    : { ...result.before, today: result.today, timezone: result.timezone };
  console.log(`Clinic date ${result.today} (${result.timezone}). Recurring LOOKBACK_DAYS remains ${LOOKBACK_DAYS}.`);
  console.log(`Historical open tickets before today: ${counts.eligibleOpen ?? result.before?.eligibleOpen}`);
  console.log("By current status:", JSON.stringify(counts.byCurrentStatus || result.before?.byCurrentStatus || {}));
  console.log(
    `Proposed: cancel ${counts.proposedCancel ?? result.before?.proposedCancel} (Waiting/Called), needs_review ${
      counts.proposedNeedsReview ?? result.before?.proposedNeedsReview
    } (In Treatment).`
  );
}

async function main() {
  const apply = process.argv.includes("--apply");
  if (process.argv.includes("--dry-run") && apply) {
    throw new Error("Pass only one of --dry-run or --apply.");
  }
  const result = await backfillHistoricalQueueDays(db, new Date(), { dryRun: !apply });
  printPreview(result);
  if (result.dryRun) {
    console.log("Dry-run only. Re-run with --apply after npm run migrate:queue-day-closure.");
    return result;
  }
  console.log(`Applied. Queue rows updated: ${result.closed}. Remaining historical open: ${result.remainingOpen}.`);
  return result;
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("Queue day closure history backfill failed:", error.message);
      process.exit(1);
    });
}

module.exports = { main };
