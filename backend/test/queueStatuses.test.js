"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { closedDayTargetStatus } = require("../services/queueStatuses");

test("end-of-day targets cancel Waiting and Called, and hold In Treatment for dentist review", () => {
  assert.equal(closedDayTargetStatus("waiting"), "cancelled");
  assert.equal(closedDayTargetStatus("checked_in"), "cancelled");
  assert.equal(closedDayTargetStatus("called"), "cancelled");
  assert.equal(closedDayTargetStatus("preparing"), "cancelled");
  assert.equal(closedDayTargetStatus("dentist"), "needs_review");
  assert.equal(closedDayTargetStatus("called", { servingStarted: true }), "needs_review");
  assert.equal(closedDayTargetStatus("completed"), "completed");
  assert.equal(closedDayTargetStatus("cancelled"), "cancelled");
});
