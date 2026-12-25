"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { finalizeNeedsReviewVisit } = require("../services/queueDayClosure");

test("needs-review cancel rejects an empty reason before touching the database", async () => {
  await assert.rejects(
    () =>
      finalizeNeedsReviewVisit(null, {
        queueId: 88,
        patientUserId: "42",
        outcome: "cancelled",
        reason: "   ",
      }),
    (error) => error.status === 400 && /cancellation reason is required/i.test(error.message)
  );
});

test("needs-review cancel with a reason reaches the database lookup", async () => {
  let connected = false;
  const db = {
    connect: async () => {
      connected = true;
      throw new Error("stop after connect");
    },
  };
  await assert.rejects(
    () =>
      finalizeNeedsReviewVisit(db, {
        queueId: 88,
        patientUserId: "42",
        outcome: "cancelled",
        reason: "Patient left before treatment",
      }),
    (error) => error.message === "stop after connect"
  );
  assert.equal(connected, true);
});
