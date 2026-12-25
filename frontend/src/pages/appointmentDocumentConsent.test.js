import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const page = fs.readFileSync(path.join(root, "pages", "AppointmentsPage.jsx"), "utf8");
const modal = fs.readFileSync(path.join(root, "components", "PatientDocumentConsentModal.jsx"), "utf8");
const css = fs.readFileSync(path.join(root, "index.css"), "utf8");
const api = fs.readFileSync(path.join(root, "api.js"), "utf8");

test("booking shows Patient Consent and Authorization before optional document upload", () => {
  assert.match(page, /PatientDocumentConsentModal/);
  assert.match(page, /Review consent to upload/);
  assert.match(page, /documentUploadAuthorized/);
  assert.match(page, /acceptDocumentUploadConsent/);
  assert.match(page, /This step is optional/);
  assert.match(page, /disabled=\{!documentUploadAuthorized\}/);
  assert.match(api, /\/patient\/consents\/document-upload/);
  assert.match(api, /consentId/);
  assert.match(modal, /Patient Consent and Authorization/);
  assert.match(
    modal,
    /By uploading dental documents such as X-rays, dental certificates, medical certificates, or other relevant dental records, you voluntarily authorize Amethyst Dental Clinic to collect, store, access, and allow its authorized dentist to review the submitted documents for dental assessment, consultation, and treatment planning\./
  );
  assert.match(
    modal,
    /Your documents will be handled confidentially and accessed only by authorized clinic personnel for legitimate dental care and administrative purposes\./
  );
  assert.match(
    modal,
    /Uploading documents is entirely optional\. You may continue with your appointment booking without submitting supporting documents\./
  );
  assert.match(
    modal,
    /I have read and understood the above notice, and I voluntarily authorize Amethyst Dental Clinic to collect and allow its authorized dentist to review the documents I submit\./
  );
  assert.match(modal, /Agree and Continue/);
  assert.match(modal, /Cancel \/ Do Not Agree/);
  assert.match(modal, /disabled=\{busy \|\| !checked\}/);
  assert.match(css, /\.booking-consent-modal/);
  assert.match(css, /@media \(max-width: 520px\) \{[\s\S]*\.booking-consent-modal/);
});
