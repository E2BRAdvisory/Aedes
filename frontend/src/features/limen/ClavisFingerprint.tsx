import { useId, useState, useSyncExternalStore } from 'react';

import { clavisService, type ClavisSnapshot } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { CircleAlertIcon, ShieldCheckIcon, TriangleAlertIcon } from '../../ui/icons';
import './Limen.css';

type ClavisUiState = 'verified' | 'different_key' | 'mismatch';

/** Worst state first: an interception warning outranks a different key, which outranks "verified". */
export function clavisUiState(s: ClavisSnapshot): ClavisUiState {
  if (s.mismatch > 0) return 'mismatch';
  // only a different `kid` (or plaintext) shows the badge; a failed tag with our own kid is dropped silently and counted ([02] line 333)
  if (s.differentKey > 0) return 'different_key';
  return 'verified';
}

/**
 * Limen: the short fingerprint of the room key (`xxxx xxxx xxxx xxxx`, JetBrains Mono) with the state of the relay
 * encryption, to compare verbally with the other participants (01 section 4.8). It never shows the key. The state is
 * written out (not only coloured) and announced through a polite live region; a failed DTLS attestation also raises a
 * terracotta banner with `role="alert"`. The panel states that `@ai` requests bypass the key.
 */
export function ClavisFingerprint() {
  const { t } = useI18n();
  const snap = useSyncExternalStore(clavisService.subscribe, clavisService.getSnapshot, clavisService.getSnapshot);
  const [open, setOpen] = useState(false);
  const panelId = useId();

  if (snap.status === 'off') return null;
  if (snap.status === 'pending') {
    return (
      <span className="ae-clavis__notice" role="status">
        {t('Setting up the room key. Nothing is sent without it.')}
      </span>
    );
  }
  if (snap.status === 'error') {
    return (
      <span className="ae-clavis__notice ae-clavis__notice--error" role="alert">
        {t('The room key could not be set up. Chat, captions, whiteboard and shared files are blocked, and nothing is sent unencrypted.')}
      </span>
    );
  }
  if (snap.status === 'invalid') {
    return (
      <span className="ae-clavis__notice" role="status">
        {t('The key in this link is not valid: this room is not end-to-end encrypted.')}
      </span>
    );
  }

  const state = clavisUiState(snap);
  const label =
    state === 'mismatch' ? t('Possible interception') : state === 'different_key' ? t('Different key') : t('Relay encrypted');
  return (
    <>
      <span
        className="ae-clavis"
        data-state={state}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <button
          type="button"
          className="ae-clavis__chip"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={t('Room key fingerprint {{fingerprint}}: {{state}}', { ns: 'labels', vars: { fingerprint: snap.fingerprint ?? '', state: label } })}
          onClick={() => {
            setOpen((o) => !o);
          }}
        >
          {state === 'mismatch' ? <CircleAlertIcon /> : state === 'different_key' ? <TriangleAlertIcon /> : <ShieldCheckIcon />}
          <span className="ae-clavis__digits">{snap.fingerprint}</span>
          <span className="ae-clavis__state">{label}</span>
        </button>
        <span className="ae-visually-hidden" role="status">
          {label}
        </span>
        {open ? (
          <div id={panelId} className="ae-clavis__panel" role="group" aria-label={t('About the room key')}>
            <p>{t('Compare these digits with the other participants, aloud. If they differ, someone joined with another key.')}</p>
            <p>{t('The key protects chat, captions, whiteboard, annotations, file details and shared position that travel through the server, and authenticates the media connections.')}</p>
            <p>{t('Participants with the same digits use the same key. This does not verify who they are.')}</p>
            {snap.persisted ? null : <p className="ae-clavis__warning">{t('The key could not be saved in this tab: after a reload or a sign-in this room opens without encryption.')}</p>}
            <p className="ae-clavis__note">{t('Messages to @ai are readable by the server and the AI provider: the room key does not protect them.')}</p>
          </div>
        ) : null}
      </span>
      {state === 'mismatch' ? (
        <div className="ae-clavis__banner" role="alert">
          {t('Possible interception: the media of {{count}} participant(s) could not be verified against the room key, and those connections were closed.', {
            ns: 'toasts',
            count: snap.mismatch,
          })}
        </div>
      ) : null}
    </>
  );
}
