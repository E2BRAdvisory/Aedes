import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { getPlayer, isSafePlayerUrl, type PlayerApi } from '../../app/services';
import { URLMaxLen } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { selectPeerList, usePeersStore } from '../../store/peersStore';
import { Button } from '../../ui/Button';
import { Select, type SelectOption } from '../../ui/Select';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { sharePlayerUrl } from './commands';
import './ShareVideo.css';

export interface ShareVideoFormProps {
  /** Prefilled link (a link from the chat). */
  initialUrl?: string;
  /** Preselected recipient (`''`/undefined = everyone in the room). */
  initialTarget?: string;
  /** Called after the server accepted the share. */
  onShared?: () => void;
  /** Player commands; the registered ones by default. Test seam. */
  api?: PlayerApi;
  /** Ref to the field, for a host that wants to focus it. */
  inputRef?: RefObject<HTMLInputElement | null>;
}

/**
 * Link field + recipient + "Share". Used by the share dialog and by the settings card.
 *
 *  - Clipboard: the "Paste from clipboard" button is the only thing that reads it (an explicit gesture, nothing happens on
 *    mount); the text fills the field only if it is a valid link, and a denied permission is not an error.
 *  - Recipient: the whole room or one participant (`targetPeerId`). If the chosen participant leaves the form says so and does
 *    NOT fall back to the whole room.
 *  - A link the player cannot use, or one the server refuses (`player.invalid_url`), is shown inline and as a toast.
 */
export function ShareVideoForm({ initialUrl = '', initialTarget = '', onShared, api, inputRef }: ShareVideoFormProps) {
  const { t, translateError } = useI18n();
  const ownInputRef = useRef<HTMLInputElement | null>(null);
  const urlId = useId();
  const targetId = useId();
  const errorId = useId();
  const peers = usePeersStore(useShallow(selectPeerList));
  const [url, setUrl] = useState(initialUrl);
  const [target, setTarget] = useState(initialTarget);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const mounted = useRef(true);
  const names = useRef(new Map<string, string>());
  for (const peer of peers) names.current.set(peer.peerId, peer.name);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const present = target === '' || peers.some((p) => p.peerId === target);
  const options = useMemo(() => {
    const list: SelectOption[] = [{ value: '', label: t('Everyone in the room', { ns: 'labels' }) }, ...peers.map((p) => ({ value: p.peerId, label: p.name }))];
    // the participant that was chosen left: keep the choice visible (and unusable) instead of silently widening it to everyone
    if (!present) list.push({ value: target, label: t('{{name}} (left the room)', { ns: 'labels', vars: { name: names.current.get(target) ?? target } }), disabled: true });
    return list;
  }, [peers, present, target, t]);

  // `navigator.clipboard` is missing outside secure contexts and in some embedded browsers
  const readClipboard = typeof navigator === 'undefined' ? undefined : (navigator as { clipboard?: Clipboard }).clipboard?.readText.bind(navigator.clipboard);
  const canPaste = readClipboard !== undefined;
  const paste = (): void => {
    if (readClipboard === undefined) return;
    setNote(null);
    void readClipboard().then(
      (text) => {
        if (!mounted.current) return;
        const value = text.trim();
        if (isSafePlayerUrl(value)) {
          setUrl(value);
          setError(null);
          announce(t('Link pasted from the clipboard', { ns: 'toasts' }));
        } else {
          setNote(t('The clipboard does not hold a valid link.', { ns: 'labels' }));
        }
      },
      () => undefined, // permission denied or no clipboard: nothing to report, the field stays as it is
    );
  };

  const fail = (code: string): void => {
    const message = translateError(code);
    setError(message);
    toastQueue.push({ kind: 'error', message });
    (inputRef ?? ownInputRef).current?.focus();
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (busy || !present) return;
    const value = url.trim();
    if (!isSafePlayerUrl(value)) {
      fail('player.invalid_url');
      return;
    }
    setBusy(true);
    setError(null);
    void sharePlayerUrl(value, target === '' ? undefined : target, api ?? getPlayer()).then((outcome) => {
      if (!mounted.current) return;
      setBusy(false);
      if (outcome.ok) {
        const name = target === '' ? null : (names.current.get(target) ?? null);
        toastQueue.push({
          kind: 'success',
          message: name === null ? t('Video shared with the room', { ns: 'toasts' }) : t('Video shared with {{name}}', { ns: 'toasts', vars: { name } }),
        });
        setUrl('');
        onShared?.();
      } else {
        fail(outcome.code);
      }
    });
  };

  return (
    <form className="ae-share" onSubmit={submit} noValidate>
      <div className="ae-share__field">
        <label htmlFor={urlId} className="ae-share__label">
          {t('Video or audio link', { ns: 'labels' })}
        </label>
        <input
          ref={inputRef ?? ownInputRef}
          id={urlId}
          type="text"
          inputMode="url"
          className="ae-share__input"
          value={url}
          maxLength={URLMaxLen}
          placeholder="https://"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
          onChange={(e) => {
            setUrl(e.currentTarget.value);
            setError(null);
            setNote(null);
          }}
        />
        <span className="ae-share__hint">{t('YouTube, or a direct mp4, webm, ogg or mp3 link.', { ns: 'labels' })}</span>
        {canPaste && (
          <div className="ae-share__row">
            <Button size="sm" variant="ghost" onClick={paste}>
              {t('Paste from clipboard', { ns: 'buttons' })}
            </Button>
          </div>
        )}
        {note !== null && (
          <span role="status" className="ae-share__hint">
            {note}
          </span>
        )}
      </div>
      <div className="ae-share__field">
        <label htmlFor={targetId} className="ae-share__label">
          {t('Share with', { ns: 'labels' })}
        </label>
        <Select id={targetId} value={target} onValueChange={setTarget} options={options} label={t('Share with', { ns: 'labels' })} />
      </div>
      {(error !== null || !present) && (
        <span id={errorId} role="alert" className="ae-share__error">
          {error ?? t('That participant left the room. Choose who should see it.', { ns: 'labels' })}
        </span>
      )}
      <div className="ae-share__actions">
        <Button type="submit" variant="primary" loading={busy} disabled={url.trim() === '' || !present}>
          {t('Share', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}