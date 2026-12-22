import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import test from "node:test";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dashboard = fs.readFileSync(path.join(root, "pages", "DashboardPage.jsx"), "utf8");
const queuePage = fs.readFileSync(path.join(root, "pages", "QueuePage.jsx"), "utf8");
const css = fs.readFileSync(path.join(root, "index.css"), "utf8");
const premium = fs.readFileSync(path.join(root, "patientPortalPremium.css"), "utf8");
const skeleton = fs.readFileSync(path.join(root, "components", "SkeletonScreen.jsx"), "utf8");

test("Patient Dashboard no longer shows the book-a-visit banner or check-in card", () => {
  assert.doesNotMatch(dashboard, /Ready when you are/);
  assert.doesNotMatch(dashboard, /Your care, on your schedule/i);
  assert.doesNotMatch(dashboard, /Book a visit/);
  assert.doesNotMatch(dashboard, /patient-checkin-card/);
  assert.doesNotMatch(dashboard, /PatientQrCheckInScanner/);
  assert.doesNotMatch(dashboard, /Scan staff QR/);
  assert.doesNotMatch(dashboard, /View queue status/);
  assert.doesNotMatch(dashboard, /Clinic arrival/i);
  assert.doesNotMatch(css, /patient-checkin-card/);
  assert.doesNotMatch(premium, /patient-checkin-card/);
  assert.doesNotMatch(skeleton, /patient-checkin-card/);
});

test("Patient Dashboard still shows next visit, queue ticket, and waiting time", () => {
  assert.match(dashboard, /next-visit-card/);
  assert.match(dashboard, /PatientQueueTicket/);
  assert.match(dashboard, /DashboardLiveQueue/);
  assert.match(dashboard, /compactQueueWaitCaption/);
  assert.match(dashboard, /Book appointment/);
  assert.match(dashboard, /Track live queue/);
});

test("Patient Dashboard balances quick actions and notification updates", () => {
  assert.match(dashboard, /dashboard-updates-card/);
  assert.match(dashboard, /dashboard-updates-card__actions/);
  assert.match(css, /\.dashboard-lower-grid \{[\s\S]*align-items: stretch;/);
  assert.match(css, /\.dashboard-updates-card__row strong,[\s\S]*white-space: normal;/);
  assert.doesNotMatch(dashboard, /staff-heading-actions/);
});

test("Queue page still offers check-in QR scanning", () => {
  assert.match(queuePage, /PatientQrCheckInScanner/);
  assert.match(queuePage, /Check-In/);
});
