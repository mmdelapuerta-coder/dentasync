import { createPortal } from "react-dom";
import { ShieldCheck, X } from "lucide-react";

export const DOCUMENT_UPLOAD_CONSENT_TITLE = "Patient Consent and Authorization";

export const DOCUMENT_UPLOAD_CONSENT_PARAGRAPHS = [
  "By uploading dental documents such as X-rays, dental certificates, medical certificates, or other relevant dental records, you voluntarily authorize Amethyst Dental Clinic to collect, store, access, and allow its authorized dentist to review the submitted documents for dental assessment, consultation, and treatment planning.",
  "Your documents will be handled confidentially and accessed only by authorized clinic personnel for legitimate dental care and administrative purposes.",
  "Uploading documents is entirely optional. You may continue with your appointment booking without submitting supporting documents.",
];

export const DOCUMENT_UPLOAD_CONSENT_CHECKBOX_LABEL =
  "I have read and understood the above notice, and I voluntarily authorize Amethyst Dental Clinic to collect and allow its authorized dentist to review the documents I submit.";

export function PatientDocumentConsentModal({
  open,
  checked,
  onCheckedChange,
  onAgree,
  onDecline,
  busy = false,
}) {
  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="legal-modal-backdrop booking-consent-backdrop">
      <div
        className="legal-modal booking-consent-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="booking-consent-title"
      >
        <header className="legal-modal__header">
          <h2 id="booking-consent-title">
            <ShieldCheck size={18} aria-hidden="true" /> {DOCUMENT_UPLOAD_CONSENT_TITLE}
          </h2>
          <button
            type="button"
            className="booking-summary__close"
            aria-label="Close consent notice"
            onClick={onDecline}
            disabled={busy}
          >
            <X size={16} />
          </button>
        </header>
        <div className="legal-modal__body booking-consent-modal__body">
          {DOCUMENT_UPLOAD_CONSENT_PARAGRAPHS.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
          <p className="booking-consent-modal__scope">
            This authorization is only for optional supporting documents. It is not consent to undergo a dental
            procedure or treatment.
          </p>
          <label className="auth-consent__check booking-consent-modal__check">
            <input
              type="checkbox"
              checked={Boolean(checked)}
              onChange={(event) => onCheckedChange(event.target.checked)}
              disabled={busy}
            />
            <span>{DOCUMENT_UPLOAD_CONSENT_CHECKBOX_LABEL}</span>
          </label>
        </div>
        <div className="legal-modal__actions booking-consent-modal__actions">
          <button type="button" className="button button--secondary" onClick={onDecline} disabled={busy}>
            Cancel / Do Not Agree
          </button>
          <button type="button" className="button button--primary" onClick={onAgree} disabled={busy || !checked}>
            Agree and Continue
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
