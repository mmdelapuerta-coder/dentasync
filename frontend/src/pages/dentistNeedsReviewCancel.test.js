import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const queuePage = fs.readFileSync(path.join(root, "pages", "DentistQueuePage.jsx"), "utf8");
const recordsPage = fs.readFileSync(path.join(root, "pages", "DentistRecordsPage.jsx"), "utf8");
const modal = fs.readFileSync(path.join(root, "components", "NeedsReviewVisitModal.jsx"), "utf8");
const closure = fs.readFileSync(
  path.join(root, "..", "..", "backend", "services", "queueDayClosure.js"),
  "utf8"
);

function cancellationReasonReady(reason) {
  return String(reason || "").trim().length > 0;
}

test("Needs Review cancel requires a reason in the Amethyst modal before submit", () => {
  assert.equal(cancellationReasonReady(""), false);
  assert.equal(cancellationReasonReady("   "), false);
  assert.equal(cancellationReasonReady("Patient left"), true);

  assert.match(modal, /DentistModal/);
  assert.match(modal, /Cancellation reason/);
  assert.match(modal, /disabled=\{!canConfirm\}/);
  assert.match(modal, /cancellationReasonReady\(reason\)/);
  assert.match(modal, /Keep review open/);
  assert.match(modal, /placeholder="Required"/);

  assert.match(queuePage, /NeedsReviewVisitModal/);
  assert.match(queuePage, /confirmReview\(entry, "cancelled"\)/);
  assert.match(queuePage, /reviewDentistQueueEntry/);
  assert.doesNotMatch(queuePage, /window\.prompt/);

  assert.match(recordsPage, /NeedsReviewVisitModal/);
  assert.match(recordsPage, /openReviewVisit\(visit, "cancelled"\)/);
  assert.match(recordsPage, /recordsApi\.reviewVisit/);
  assert.doesNotMatch(recordsPage, /window\.prompt/);

  assert.match(closure, /cancelled" && !cancelReason/);
});
