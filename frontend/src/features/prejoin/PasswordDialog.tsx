import { useEffect, useId, useRef, useState, type RefObject, type SyntheticEvent } from 'react';

import { tNode } from '../../i18n/nodes';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { announce } from '../../ui/announcer';

/** `room.denied{locked}` details: asked for the first time, wrong, or too many wrong attempts (blocked for a while). */
export type PasswordDialogMode = 'required' | 'invalid' | 'blocked';

export interface PasswordDialogProps {
  open: boolean;
  mode: PasswordDialogMode;
  /** `mode === 'blocked'`: how long the server asks to wait (`retryAfterMs`). */
  retryAfterMs?: number | undefined;
  /** A join with the typed password is in flight. */
  busy?: boolean | undefined;
  /** Receives the typed password; the dialog forgets it right away. The caller must not store it. */
  onSubmit: (password: string) => void;
  onCancel: () => void;
  /** The block expired: the caller switches to `required`. */
  onUnblocked?: (() => void) | undefined;
}

/** Room password limit of `room.join.password` (bytes). */
const PASSWORD_MAX_BYTES = 128;
/** Unknown or missing `retryAfterMs`: wait this long (the server window is 15 minutes). */
const FALLBACK_BLOCK_MS = 15 * 60_000;
const ANNOUNCE_EVERY_S = 60;
const MAX_BLOCK_MS = 24 * 3600_000;

function formatClock(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * The wait after too many wrong passwords. Mounted only while blocked, so every block starts from a fresh deadline (fixed at
 * mount, clock-based: a throttled background tab does not stretch the wait). The visible clock ticks every second but is not
 * a live region; screen readers get a coarse announcement (start, every minute, end).
 */
function BlockedCountdown({ durationMs, onUnblocked }: { durationMs: number; onUnblocked?: (() => void) | undefined }) {
  const { t } = useI18n();
  const [remaining, setRemaining] = useState(() => Math.ceil(durationMs / 1000));
  useEffect(() => {
    const deadline = Date.now() + durationMs;
    const timer = setInterval(() => {
      const next = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(next);
      if (next === 0) clearInterval(timer);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [durationMs]);

  const lastAnnounced = useRef<number | null>(null);
  useEffect(() => {
    if (remaining === 0) {
      announce(t('You can try the password again now.'));
      onUnblocked?.();
      return;
    }
    if ((lastAnnounced.current === null || remaining % ANNOUNCE_EVERY_S === 0) && lastAnnounced.current !== remaining) {
      lastAnnounced.current = remaining;
      announce(t('Too many wrong passwords. Try again in {{time}}.', { vars: { time: formatClock(remaining) } }));
    }
  }, [remaining, onUnblocked, t]);

  return (
    <p className="pj-password__countdown" data-testid="pj-countdown">
      {tNode(t, 'Try again in {{time}}', {}, { time: <span className="pj-mono">{formatClock(remaining)}</span> })}
    </p>
  );
}

/**
 * Asks for the room password. The password lives only in this component's state while the dialog is open: it is passed to
 * `onSubmit`, cleared on submit and gone when the dialog closes (the content unmounts). Never stored, logged or echoed.
 */
export function PasswordDialog({ open, mode, retryAfterMs, busy = false, onSubmit, onCancel, onUnblocked }: PasswordDialogProps) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={t('This room is protected', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      size="sm"
      dismissible={!busy}
      initialFocusRef={input}
    >
      <PasswordForm input={input} mode={mode} retryAfterMs={retryAfterMs} busy={busy} onSubmit={onSubmit} onCancel={onCancel} onUnblocked={onUnblocked} />
    </Dialog>
  );
}

function PasswordForm({ input, mode, retryAfterMs, busy, onSubmit, onCancel, onUnblocked }: Omit<PasswordDialogProps, 'open'> & { input: RefObject<HTMLInputElement | null> }) {
  const { t } = useI18n();
  // Uncontrolled on purpose: a controlled input mirrors the secret into the DOM `value` attribute (and outerHTML).
  const [empty, setEmpty] = useState(true);
  const [tooLong, setTooLong] = useState(false);
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const blocked = mode === 'blocked';
  const blockMs = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, MAX_BLOCK_MS) : FALLBACK_BLOCK_MS;

  // After a wrong password the field is empty again: focus returns to it so the next attempt is one keystroke away.
  useEffect(() => {
    if (!blocked && !busy) input.current?.focus();
  }, [blocked, busy, mode, input]);

  // The secret never outlives the dialog: cleared on unmount (close) as well as on submit.
  useEffect(() => {
    const field = input.current;
    return () => {
      if (field) field.value = '';
    };
  }, [input, blocked]);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const field = input.current;
    const password = field?.value ?? '';
    if (blocked || busy || field === null || password === '') return;
    if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) {
      setTooLong(true);
      return;
    }
    field.value = '';
    setEmpty(true);
    setTooLong(false);
    onSubmit(password);
  };

  return (
    <form className="pj-password" onSubmit={submit} noValidate>
      <p className="pj-password__lead">
        {blocked ? t('Too many wrong passwords from this connection.', { ns: 'dialogs' }) : t('Enter the room password to join.', { ns: 'dialogs' })}
      </p>
      {blocked ? (
        <BlockedCountdown durationMs={blockMs} onUnblocked={onUnblocked} />
      ) : (
        <div className="pj-field">
          <label className="pj-field__label" htmlFor={inputId}>
            {t('Room password')}
          </label>
          <input
            ref={input}
            id={inputId}
            className="pj-input"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy}
            aria-invalid={mode === 'invalid' || tooLong ? true : undefined}
            aria-describedby={mode === 'invalid' || tooLong ? errorId : undefined}
            onChange={(event) => {
              setEmpty(event.target.value === '');
              setTooLong(false);
            }}
          />
          {(mode === 'invalid' || tooLong) && (
            <p id={errorId} className="pj-field__error" role="alert">
              {tooLong ? t('That password is too long.') : t('Wrong password. Try again.')}
            </p>
          )}
        </div>
      )}
      <div className="pj-password__actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {t('Cancel', { ns: 'buttons' })}
        </Button>
        <Button type="submit" variant="primary" loading={busy === true} disabled={blocked || empty}>
          {t('Join room', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}
