import { useId, useMemo, useRef, useState } from 'react';

import { getCaptions } from '../../app/services';
import type { Features } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { collabStore, useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Select } from '../../ui/Select';
import { announce } from '../../ui/announcer';
import './captions.css';
import { refusalText } from './errors';

type Scope = 'everyone' | 'me';
type Engine = 'webspeech' | 'whisper';

/** Opens the start dialog (the More menu entry of the dock). */
export function openCaptionsStart(): void {
  collabStore.getState().setCaptionsState({ startOpen: true });
}
const closeCaptionsStart = (): void => {
  collabStore.getState().setCaptionsState({ startOpen: false });
};

/**
 * Starting live captions: the language (the browser's by default), and, for a presenter, whether to ask the whole room or to
 * caption only oneself. Starting with the microphone off asks for a confirmation first, because nothing is recognised until the
 * microphone is on the air. Mounted only while open, so the choices never outlive the dialog.
 */
export function CaptionsStartDialog() {
  const open = useCollabStore((s) => s.captions.startOpen);
  return open ? <StartDialogContent /> : null;
}

function StartDialogContent() {
  const i18n = useI18n();
  const { t, language } = i18n;
  const role = useRoomStore((s) => s.role);
  const api = getCaptions();
  const canAsk = role === 'host' || role === 'presenter';
  // a server that switches Web Speech off (`features.captions.webSpeech`) does not offer it; a welcome without the block is "not switched off"
  const webSpeechOffered = useRoomStore((s) => {
    const feature: Features['captions'] | undefined = s.serverInfo?.features.captions;
    return feature?.webSpeech;
  });
  // the room key can arrive while the dialog is open: re-render when it does
  useRoomStore((s) => s.clavis.enabled);
  const sealed = api.e2ee();
  const whisperOnServer = useRoomStore((s) => {
    const feature: Features['captions'] | undefined = s.serverInfo?.features.captions;
    return feature?.whisper.enabled === true;
  });
  // the server offers Whisper but this room is sealed: shown disabled, with the reason
  const whisperBlocked = sealed && whisperOnServer;
  const available = api.engines();
  const choices = useMemo<Engine[]>(() => {
    const list: Engine[] = [];
    if (available.webspeech && webSpeechOffered !== false) list.push('webspeech');
    if (available.whisper) list.push('whisper');
    // a presenter can still ask the others' browsers for Web Speech when this one cannot caption
    return list.length === 0 && canAsk ? ['webspeech'] : list;
  }, [available.webspeech, available.whisper, webSpeechOffered, canAsk]);
  const [picked, setEngine] = useState<Engine>(() => choices[0] ?? 'webspeech');
  // a choice that stopped being on offer (the room became sealed while the dialog was open) falls back to the first one that is
  const engine: Engine = choices.includes(picked) ? picked : (choices[0] ?? 'webspeech');
  const canLocal = engine === 'whisper' ? available.whisper : available.webspeech;
  const [lang, setLang] = useState(() => api.defaultLanguage());
  const [scope, setScope] = useState<Scope>(canAsk ? 'everyone' : 'me');
  const [phase, setPhase] = useState<'form' | 'micoff'>('form');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groupId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const options = useMemo(() => api.languages(language).map((l) => ({ value: l.tag, label: l.label })), [api, language]);

  const start = async (micOffConfirmed: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    const opts = { ...(engine === 'whisper' ? { engine } : {}), ...(micOffConfirmed ? { micOffConfirmed } : {}) };
    const live = getCaptions(); // the engine of the visit as of NOW (a rejoin while the dialog is open builds a new one)
    const result = scope === 'everyone' ? await live.requestStart(lang, opts) : live.startLocal(lang, opts);
    setBusy(false);
    if (result.ok) {
      announce(scope === 'everyone' ? t('Live captions requested for everyone', { ns: 'toasts' }) : t('Live captions started', { ns: 'toasts' }));
      closeCaptionsStart();
      return;
    }
    if (result.code === 'mic_off') {
      setPhase('micoff');
      return;
    }
    setPhase('form');
    setError(refusalText(i18n, result.code));
  };

  const closeLabel = t('Close', { ns: 'buttons' });
  if (choices.length === 0) {
    return (
      <Dialog open size="sm" title={t('Live captions', { ns: 'dialogs' })} closeLabel={closeLabel} onClose={closeCaptionsStart} footer={<Button onClick={closeCaptionsStart}>{closeLabel}</Button>}>
        <p className="ae-captions-dialog__text">{t('This browser cannot recognise speech, so it cannot caption your voice.', { ns: 'dialogs' })}</p>
        {whisperBlocked && <p className="ae-captions-dialog__text">{t('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.', { ns: 'dialogs' })}</p>}
      </Dialog>
    );
  }
  if (phase === 'micoff') {
    return (
      <Dialog
        open
        role="alertdialog"
        size="sm"
        title={t('Your microphone is off', { ns: 'dialogs' })}
        description={t('Nothing is captioned until you turn the microphone on. Start the captions anyway?', { ns: 'dialogs' })}
        closeLabel={closeLabel}
        initialFocusRef={cancelRef}
        onClose={busy ? () => undefined : closeCaptionsStart}
        footer={
          <div className="ae-captions-dialog__footer">
            <Button
              ref={cancelRef}
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setPhase('form');
              }}
            >
              {t('Back', { ns: 'buttons' })}
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void start(true)}>
              {t('Start anyway', { ns: 'buttons' })}
            </Button>
          </div>
        }
      />
    );
  }
  return (
    <Dialog
      open
      size="sm"
      title={t('Live captions', { ns: 'dialogs' })}
      description={
        engine === 'whisper'
          ? t('Your voice is recorded in short pieces and sent to this server, which passes it to a speech-to-text service. Only the resulting text is shared with the room.', { ns: 'dialogs' })
          : t('Speech is recognised by your browser, which may send your voice to its own speech service. Only the resulting text is shared with the room.', { ns: 'dialogs' })
      }
      closeLabel={closeLabel}
      onClose={busy ? () => undefined : closeCaptionsStart}
      footer={
        <div className="ae-captions-dialog__footer">
          <Button variant="secondary" disabled={busy} onClick={closeCaptionsStart}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void start(false)}>
            {t('Start captions', { ns: 'buttons' })}
          </Button>
        </div>
      }
    >
      <div className="ae-captions-dialog__field">
        <label id={`${groupId}-lang`} className="ae-captions-dialog__label">
          {t('Spoken language', { ns: 'labels' })}
        </label>
        <Select labelledBy={`${groupId}-lang`} value={lang} options={options} onValueChange={setLang} />
      </div>
      {(choices.length > 1 || whisperBlocked) && (
        <fieldset className="ae-captions-dialog__scope">
          <legend className="ae-captions-dialog__label">{t('Recognition engine', { ns: 'labels' })}</legend>
          <label className="ae-captions-dialog__radio">
            <input
              type="radio"
              name={`${groupId}-engine`}
              checked={engine === 'webspeech'}
              onChange={() => {
                setEngine('webspeech');
              }}
            />
            {t('Browser speech recognition', { ns: 'labels' })}
          </label>
          <label className="ae-captions-dialog__radio">
            <input
              type="radio"
              name={`${groupId}-engine`}
              checked={engine === 'whisper'}
              disabled={whisperBlocked}
              aria-describedby={whisperBlocked ? `${groupId}-e2ee` : undefined}
              onChange={() => {
                setEngine('whisper');
              }}
            />
            {t('Server transcription (Whisper)', { ns: 'labels' })}
          </label>
          {whisperBlocked && (
            <p id={`${groupId}-e2ee`} className="ae-captions-dialog__text">
              {t('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.', { ns: 'dialogs' })}
            </p>
          )}
        </fieldset>
      )}
      {canAsk && canLocal && (
        <fieldset className="ae-captions-dialog__scope">
          <legend className="ae-captions-dialog__label">{t('Who is captioned', { ns: 'labels' })}</legend>
          <label className="ae-captions-dialog__radio">
            <input
              type="radio"
              name={`${groupId}-scope`}
              checked={scope === 'everyone'}
              onChange={() => {
                setScope('everyone');
              }}
            />
            {t('Everyone in the room (each person is asked first)', { ns: 'labels' })}
          </label>
          <label className="ae-captions-dialog__radio">
            <input
              type="radio"
              name={`${groupId}-scope`}
              checked={scope === 'me'}
              onChange={() => {
                setScope('me');
              }}
            />
            {t('Only me', { ns: 'labels' })}
          </label>
        </fieldset>
      )}
      {canAsk && !canLocal && <p className="ae-captions-dialog__text">{t('This browser cannot caption your own voice, but the captions can be asked of the others.', { ns: 'dialogs' })}</p>}
      {error !== null && (
        <p className="ae-captions-dialog__error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
