import { useId, useRef, useState, type ReactNode } from 'react';

import { ModerationReasonMaxLen } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import './moderation.css';
import { codePoints } from './permissions';

export interface ConfirmDialogProps {
  title: string;
  /** Plain text. The name of a participant is interpolated by the caller and rendered as text. */
  description: ReactNode;
  confirmLabel: string;
  /** Offers the optional reason field (`ModerationReasonMaxLen` code points). */
  withReason?: boolean;
  /** Runs the command; the dialog stays busy until it settles and closes afterwards. */
  onConfirm: (reason: string | undefined) => Promise<unknown>;
  onClose: () => void;
}

/**
 * Confirmation of a destructive moderation action: `alertdialog`, initial focus on the NON destructive button, Escape
 * and the close button cancel, the confirm button is Terracotta. Mounted only while open, so the typed reason never
 * outlives the dialog.
 */
export function ConfirmDialog({ title, description, confirmLabel, withReason = false, onConfirm, onClose }: ConfirmDialogProps) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const fieldId = useId();
  const errorId = useId();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const trimmed = reason.trim();
  const tooLong = codePoints(trimmed) > ModerationReasonMaxLen;

  const confirm = async () => {
    if (busy || tooLong) return;
    setBusy(true);
    try {
      await onConfirm(trimmed === '' ? undefined : trimmed);
    } finally {
      setBusy(false);
      onClose();
    }
  };

  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={title}
      description={description}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={busy ? () => undefined : onClose}
      initialFocusRef={cancelRef}
      footer={
        <div className="ae-mod-footer">
          <Button ref={cancelRef} variant="secondary" onClick={onClose} disabled={busy}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button variant="danger" loading={busy} disabled={tooLong} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {withReason && (
        <div className="ae-mod-field">
          <label htmlFor={fieldId} className="ae-mod-field__label">
            {t('Reason (optional)', { ns: 'labels' })}
          </label>
          <input
            id={fieldId}
            type="text"
            className="ae-mod-input"
            value={reason}
            autoComplete="off"
            aria-invalid={tooLong}
            aria-describedby={tooLong ? errorId : undefined}
            onChange={(e) => {
              setReason(e.target.value);
            }}
          />
          <span className="ae-mod-field__hint">
            {codePoints(trimmed)}/{ModerationReasonMaxLen}
          </span>
          {tooLong && (
            <span id={errorId} role="alert" className="ae-mod-field__error">
              {t('The reason is too long.', { ns: 'labels' })}
            </span>
          )}
        </div>
      )}
    </Dialog>
  );
}
