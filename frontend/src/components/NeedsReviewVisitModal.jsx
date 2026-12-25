import { DentistModal } from "./DentistUI";

export function cancellationReasonReady(reason) {
  return String(reason || "").trim().length > 0;
}

export function NeedsReviewVisitModal({
  outcome,
  copy,
  reason,
  onReasonChange,
  busy = false,
  onClose,
  onConfirm,
}) {
  const cancelled = outcome === "cancelled";
  const title = cancelled ? "Cancel visit?" : "Complete visit?";
  const confirmLabel = cancelled ? "Cancel visit" : "Complete visit";
  const canConfirm = !busy && (!cancelled || cancellationReasonReady(reason));

  return (
    <DentistModal
      title={title}
      onClose={() => {
        if (!busy) onClose?.();
      }}
    >
      <p className="dentist-confirm-copy">{copy}</p>
      {cancelled ? (
        <label className="field">
          <span>Cancellation reason</span>
          <textarea
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
            rows={3}
            required
            placeholder="Required"
            aria-required="true"
          />
        </label>
      ) : null}
      <div className="dentist-modal__actions">
        <button type="button" className="button button--secondary" onClick={onClose} disabled={Boolean(busy)}>
          Keep review open
        </button>
        <button type="button" className="button button--primary" onClick={onConfirm} disabled={!canConfirm}>
          {busy ? "Saving…" : confirmLabel}
        </button>
      </div>
    </DentistModal>
  );
}
