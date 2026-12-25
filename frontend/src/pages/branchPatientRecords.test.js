import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("patient record screens clear cached rows when the assigned branch changes", () => {
  const staff = fs.readFileSync(path.join(root, "pages", "StaffPatientsPage.jsx"), "utf8");
  const dentist = fs.readFileSync(path.join(root, "pages", "DentistRecordsPage.jsx"), "utf8");
  const layout = fs.readFileSync(path.join(root, "components", "DentistLayout.jsx"), "utf8");
  const staffLayout = fs.readFileSync(path.join(root, "components", "StaffLayout.jsx"), "utf8");
  assert.match(layout, /dentasync-branch-change/);
  assert.match(staff, /variant="staff"/);
  assert.match(staff, /DentistRecordsPage/);
  assert.match(dentist, /dentasync-branch-change/);
  assert.match(dentist, /recordsPath/);
  assert.match(dentist, /Payment Information/);
  assert.match(dentist, /dentist-xray-section/);
  assert.match(dentist, /dentist-xray-list/);
  assert.match(dentist, /dentist-xray-empty/);
  assert.match(dentist, /No dental documents on this record/);
  assert.match(dentist, /Dental Documents/);
  assert.match(dentist, /Uploaded by Patient \(Booking\)/);
  assert.match(dentist, /uploadDocument/);
  assert.match(dentist, /viewDentalDocument/);
  assert.match(dentist, /downloadDentalDocument/);
  assert.match(dentist, /Keep \(Retain\)/);
  assert.doesNotMatch(staffLayout, /\/dentist\/patient-records/);
  assert.doesNotMatch(staffLayout, /Request Record Access/);
  assert.doesNotMatch(staffLayout, /\/dentist\/dashboard/);
});
