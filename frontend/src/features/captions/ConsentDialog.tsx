import { useRef, useState } from 'react';

import { getCaptions } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { usePeersStore } from '../../store/peersStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { announce } from '../../ui/announcer';
import './captions.css';
import { refusalText } from './errors';

/**
 * A presenter asked the room to caption: nobody is captioned before this answer. The dialog shows while the request is
 * `pending`; Escape, the close button (named "Close") and the backdrop all DECLINE (the safe answer), and the focus starts on Decline, so a
 * stray Enter never consents. When the microphone is off the user is told once before agreeing. The requester's name comes from
 * the peer list and is rendered as text.
 */
export function CaptionsConsentDialog() {
  const pending = useCollabStore((s) => s.captions.consent === 'pending');
  return pending ? <ConsentContent /> : null;
}

function ConsentContent() {
  const i18n = useI18n();
  const { t, language } = i18n;
  const c = useCollabStore((s) => s.captions);
  const requester = usePeersStore((s) => (c.requestedBy === null ? undefined : s.peers.get(c.requestedBy)?.name));
  const api = getCaptions();
  const declineRef = useRef<HTMLButtonElement>(null);
  const [micOff, setMicOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const langTag = c.lang ?? '';
  const langName = api.languages(language).find((l) => l.tag.toLowerCase() === langTag.toLowerCase())?.label ?? langTag;
  const canAccept = c.engine === 'webspeech' && api.supported();

  const decline = (): void => {
    getCaptions().decline();
  };
  const accept = (micOffConfirmed: boolean): void => {
    const result = getCaptions().accept(micOffConfirmed ? { micOffConfirmed } : {});
    if (result.ok) {
      announce(t('Live captions started', { ns: 'toasts' }));
      return;
    }
    if (result.code === 'mic_off') setMicOff(true);
    else setError(refusalText(i18n, result.code));
  };

  const who = requester ?? t('A presenter', { ns: 'dialogs' });
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={t('Turn on live captions?', { ns: 'dialogs' })}
      description={t('{{name}} asked for live captions in {{language}}. Your speech is recognised by your browser, which may send your voice to its own speech service; only the resulting text is shared with the room.', {
        ns: 'dialogs',
        vars: { name: who, language: langName },
      })}
      closeLabel={t('Close', { ns: 'buttons' })}
      initialFocusRef={declineRef}
      onClose={decline}
      footer={
        <div className="ae-captions-dialog__footer">
          <Button ref={declineRef} variant="secondary" onClick={decline}>
            {t('Decline', { ns: 'buttons' })}
          </Button>
          {canAccept && (
            <Button
              variant="primary"
              onClick={() => {
                accept(micOff);
              }}
            >
              {micOff ? t('Start anyway', { ns: 'buttons' }) : t('Allow', { ns: 'buttons' })}
            </Button>
          )}
        </div>
      }
    >
      {!canAccept && <p className="ae-captions-dialog__text">{t('This browser cannot caption your voice with this engine.', { ns: 'dialogs' })}</p>}
      {micOff && <p className="ae-captions-dialog__text">{t('Your microphone is off: nothing is captioned until you turn it on.', { ns: 'dialogs' })}</p>}
      {error !== null && (
        <p className="ae-captions-dialog__error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
