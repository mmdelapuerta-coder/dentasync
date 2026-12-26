import { DentistModal } from "./DentistUI";

function previewKind(mimeType, filename) {
  const mime = String(mimeType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (mime.includes("pdf") || name.endsWith(".pdf")) return "pdf";
  if (mime.includes("jpeg") || mime.includes("jpg") || name.endsWith(".jpg") || name.endsWith(".jpeg")) {
    return "image";
  }
  if (mime.includes("png") || name.endsWith(".png")) return "image";
  if (mime.includes("webp") || name.endsWith(".webp")) return "image";
  return null;
}

export function DentalDocumentPreview({ document, objectUrl, error, onClose, onDownload, onReplace }) {
  if (!document) return null;
  const kind = previewKind(document.mimeType, document.filename || document.name);
  const title = document.name || document.filename || "Dental document";

  return (
    <DentistModal
      wide
      stacked
      closeOnEscape
      className="dental-doc-preview"
      title={title}
      onClose={onClose}
    >
      {error ? (
        <p className="inline-alert inline-alert--error" role="alert">
          {/unavailable|missing|re-upload/i.test(error)
            ? "File missing, please re-upload."
            : error}
        </p>
      ) : null}
      {!error && kind === "image" && objectUrl ? (
        <img className="dental-doc-preview__image" src={objectUrl} alt={title} />
      ) : null}
      {!error && kind === "pdf" && objectUrl ? (
        <iframe
          className="dental-doc-preview__frame"
          title={title}
          src={objectUrl}
        />
      ) : null}
      {!error && !kind ? (
        <p className="muted-copy">
          This file type cannot be previewed in the portal. Use Download to save a copy.
        </p>
      ) : null}
      <div className="dental-docs-actions dental-docs-actions--preview">
        <button type="button" className="button button--secondary" onClick={onClose}>
          Close
        </button>
        <button type="button" className="button button--secondary" onClick={onDownload}>
          Download
        </button>
        {error && onReplace ? (
          <label className="button button--primary">
            Replace file
            <input
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp,.pdf,.jpg,.jpeg,.png,.webp"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) onReplace(document, file);
              }}
            />
          </label>
        ) : null}
      </div>
    </DentistModal>
  );
}
