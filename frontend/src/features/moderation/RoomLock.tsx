import { useEffect, useId, useRef, useState } from 'react';

import { PasswordMaxBytes } from '../../core/signaling/protocol.gen';
import { moderation } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { toastQueue } from '../../ui/toastQueue';
import './moderation.css';
import { utf8Bytes } from './permissions';

export interface RoomLockProps {
  onClose: () => void;
}

/**
 * Room lock dialog: sets (or changes) the room password, or clears it. The password is never in React state: it lives
 * only in the value of an uncontrolled input (state keeps just its byte count). It is validated against the protocol
 * limit (1..`PasswordMaxBytes` bytes), handed to `moderation.setRoomLock`, and wiped after the send (focus returns to
 * the field when the send failed, with the error shown in the dialog) and on unmount. It never reaches a store, storage, the URL or a log. The lock state shown
 * is the server's (`roomStore.locked`, from `room.updated`), never assumed from the click.
 */
export function RoomLock({ onClose }: RoomLockProps) {
  const { t, translateError } = useI18n();
  const locked = useRoomStore((s) => s.locked);
  const fieldId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  // Uncontrolled input: the typed value never becomes a DOM attribute (`value`/outerHTML) nor React state; only its byte count does.
  const [bytes, setBytes] = useState(0);
  const [busy, setBusy] = useState(false);
  /** Localised error of the last failed send (never contains the password). */
  const [failure, setFailure] = useState<string | null>(null);
  const tooLong = bytes > PasswordMaxBytes;
  const empty = bytes === 0;

  const wipe = () => {
    if (inputRef.current) inputRef.current.value = '';
    setBytes(0);
  };
  // The portal mounts the input after this component's first effect, and React clears `inputRef` before the cleanup runs:
  // remember the element through the callback ref so that unmount can still empty it.
  const lastInput = useRef<HTMLInputElement | null>(null);
  useEffect(
    () => () => {
      if (lastInput.current) lastInput.current.value = ''; // unmount: the password does not outlive the dialog
    },
    [],
  );

  const submit = () => {
    const value = inputRef.current?.value ?? '';
    if (value === '' || utf8Bytes(value) > PasswordMaxBytes) return;
    void send(value);
  };

  const send = async (next: string | null) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    let ok = false;
    try {
      const outcome = await moderation.setRoomLock(next);
      ok = outcome.ok;
      if (outcome.ok) {
        toastQueue.push({ kind: 'success', message: next === null ? t('Room unlocked', { ns: 'toasts' }) : t('Room locked', { ns: 'toasts' }) });
      } else {
        const message = translateError(outcome.code);
        setFailure(message);
        toastQueue.push({ kind: 'error', message });
      }
    } catch {
      const message = translateError('client.disconnected');
      setFailure(message);
      toastQueue.push({ kind: 'error', message });
    } finally {
      wipe(); // the password does not outlive the request
      setBusy(false);
    }
    if (!ok) inputRef.current?.focus();
    if (ok) onClose();
  };

  return (
    <Dialog
      open
      size="sm"
      title={locked ? t('Room lock', { ns: 'dialogs' }) : t('Lock the room', { ns: 'dialogs' })}
      description={
        locked
          ? t('The room is locked with a password. Set a new one or remove the lock.', { ns: 'dialogs' })
          : t('People who join need this password. Those already in the room stay.', { ns: 'dialogs' })
      }
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={busy ? () => undefined : onClose}
      initialFocusRef={inputRef}
      footer={
        <div className="ae-mod-footer">
          {locked && (
            <Button variant="secondary" disabled={busy} onClick={() => void send(null)}>
              {t('Remove lock', { ns: 'buttons' })}
            </Button>
          )}
          <Button variant="primary" loading={busy} disabled={empty || tooLong} onClick={submit}>
            {locked ? t('Change password', { ns: 'buttons' }) : t('Lock room', { ns: 'buttons' })}
          </Button>
        </div>
      }
    >
      <form
        className="ae-mod-field"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label htmlFor={fieldId} className="ae-mod-field__label">
          {t('Room password', { ns: 'labels' })}
        </label>
        <input
          ref={(node) => {
            inputRef.current = node;
            if (node) lastInput.current = node;
          }}
          id={fieldId}
          type="password"
          className="ae-mod-input"
          autoComplete="new-password"
          spellCheck={false}
          aria-invalid={tooLong || failure !== null}
          aria-describedby={tooLong || failure !== null ? errorId : undefined}
          onInput={(e) => {
            setFailure(null);
            setBytes(utf8Bytes(e.currentTarget.value));
          }}
        />
        <span className="ae-mod-field__hint">
          {bytes}/{PasswordMaxBytes}
        </span>
        {(tooLong || failure !== null) && (
          <span id={errorId} role="alert" className="ae-mod-field__error">
            {tooLong ? t('The password is too long.', { ns: 'labels' }) : failure}
          </span>
        )}
      </form>
    </Dialog>
  );
}
