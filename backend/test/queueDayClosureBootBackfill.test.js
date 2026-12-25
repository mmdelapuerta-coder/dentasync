"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { shouldApplyHistoricalQueueBackfillOnBoot } = require("../services/queueDayClosure");

test("production boots apply historical queue backfill unless skipped", () => {
  assert.equal(shouldApplyHistoricalQueueBackfillOnBoot({ NODE_ENV: "production" }), true);
  assert.equal(shouldApplyHistoricalQueueBackfillOnBoot({ DENTASYNC_PRODUCTION: "true" }), true);
  assert.equal(
    shouldApplyHistoricalQueueBackfillOnBoot({ NODE_ENV: "production", QUEUE_EOD_HISTORICAL_BACKFILL: "skip" }),
    false
  );
  assert.equal(shouldApplyHistoricalQueueBackfillOnBoot({ NODE_ENV: "development" }), false);
  assert.equal(
    shouldApplyHistoricalQueueBackfillOnBoot({ NODE_ENV: "development", QUEUE_EOD_HISTORICAL_BACKFILL: "apply" }),
    true
  );
});
