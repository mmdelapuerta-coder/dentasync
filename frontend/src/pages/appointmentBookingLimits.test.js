import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const page = fs.readFileSync(path.join(root, "pages", "AppointmentsPage.jsx"), "utf8");
const reschedule = fs.readFileSync(path.join(root, "components", "RescheduleAppointmentModal.jsx"), "utf8");
const css = fs.readFileSync(path.join(root, "index.css"), "utf8");
const limits = fs.readFileSync(
  path.join(root, "..", "..", "backend", "services", "bookingLimits.js"),
  "utf8"
);

test("booking UI blocks a second active visit, a fourth cancel, and a full time slot", () => {
  assert.match(
    limits,
    /You already have an existing appointment\. Please contact the clinic if you have any concerns\./
  );
  assert.match(
    limits,
    /You have reached the maximum number of cancellations \(3\)\. Please contact the clinic if you have any concerns\./
  );
  assert.match(page, /bookingLimits/);
  assert.match(page, /canBook === false/);
  assert.match(page, /canCancel === false/);
  assert.match(page, /time-slot[\s\S]*is-full/);
  assert.match(page, /disabled=\{!slot\.bookable\}/);
  assert.match(reschedule, /is-full/);
  assert.match(reschedule, /disabled=\{!slot\.bookable \|\| busy\}/);
  assert.match(css, /\.time-slot\.is-full/);
  assert.match(css, /cursor: not-allowed/);
});
