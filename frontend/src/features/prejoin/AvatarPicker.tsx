import { useEffect, useId, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { isSafeImageSrc } from '../spatium/safeImage';
import { Avatar } from './Avatar';
import { AvatarError, processAvatarFile, type AvatarCanvasDeps, type AvatarErrorCode } from './avatarImage';
import { gravatarUrl } from './gravatar';

/** What the user chose. `src` is always a value that passed `isSafeImageSrc`. */
export type AvatarChoice = { kind: 'initials' } | { kind: 'gravatar' | 'url' | 'upload'; src: string };

export const INITIALS_CHOICE: AvatarChoice = { kind: 'initials' };

type Mode = 'initials' | 'gravatar' | 'url' | 'upload';

export interface AvatarPickerProps {
  name: string;
  choice: AvatarChoice;
  onChange: (choice: AvatarChoice) => void;
  /** Test seam: the canvas pipeline of the upload. */
  canvasDeps?: AvatarCanvasDeps;
}

const MODES: readonly Mode[] = ['initials', 'gravatar', 'url', 'upload'];

/** The accepted upload types, for the file picker (the real check is the magic numbers). */
const ACCEPT = 'image/png,image/jpeg,image/webp';

/**
 * Choice of the profile picture: initials, Gravatar (hash computed here; the email is not kept nor sent), an https image
 * address, or a file reduced to 128x128 locally. Everything that leaves this component passes `isSafeImageSrc`.
 */
export function AvatarPicker({ name, choice, onChange, canvasDeps }: AvatarPickerProps) {
  const { t } = useI18n();
  const groupId = useId();
  const [mode, setMode] = useState<Mode>(choice.kind);
  const [email, setEmail] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Only the latest request may apply its result; unmounting invalidates every pending one.
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  // A choice made elsewhere (the server refused the picture and the prejoin fell back to initials) moves the picker too.
  const choiceKind = choice.kind;
  useEffect(() => {
    if (choiceKind === 'initials') setMode('initials');
  }, [choiceKind]);

  const label = (m: Mode): string => {
    switch (m) {
      case 'initials':
        return t('Initials');
      case 'gravatar':
        return t('Gravatar');
      case 'url':
        return t('Image link');
      case 'upload':
        return t('Upload');
    }
  };

  const select = (next: Mode) => {
    generation.current += 1;
    setBusy(false);
    setError(null);
    setMode(next);
    if (next === 'initials') onChange(INITIALS_CHOICE);
  };

  const applyGravatar = () => {
    const ticket = ++generation.current;
    setError(null);
    setBusy(true);
    gravatarUrl(email)
      .then((address) => {
        if (ticket !== generation.current) return;
        setBusy(false);
        if (address === null || !isSafeImageSrc(address)) {
          setError(t('Enter a valid email address.'));
          return;
        }
        setEmail(''); // the address is not kept: only its hash lives on in the picture link
        onChange({ kind: 'gravatar', src: address });
      })
      .catch(() => {
        if (ticket !== generation.current) return;
        setBusy(false);
        setError(t('Gravatar could not be prepared in this browser.'));
      });
  };

  const applyUrl = () => {
    const candidate = url.trim();
    if (!isSafeImageSrc(candidate)) {
      setError(t('That image address is not allowed. Use a public https address.'));
      return;
    }
    setError(null);
    onChange({ kind: 'url', src: candidate });
  };

  const uploadError = (code: AvatarErrorCode): string => {
    switch (code) {
      case 'type':
        return t('Choose a PNG, JPEG or WebP image.');
      case 'too_large':
        return t('That file is too large. Choose an image under 8 MB.');
      case 'too_many_pixels':
        return t('That image has too many pixels. Choose a smaller one.');
      case 'encode_failed':
        return t('The picture could not be reduced enough. Try another image.');
      case 'unreadable':
        return t('That image could not be read.');
    }
  };

  const onFile = (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // the same file can be picked again after an error
    if (file === undefined) return;
    const ticket = ++generation.current;
    setError(null);
    setBusy(true);
    (canvasDeps === undefined ? processAvatarFile(file) : processAvatarFile(file, canvasDeps))
      .then((src) => {
        if (ticket !== generation.current) return;
        setBusy(false);
        onChange({ kind: 'upload', src });
      })
      .catch((e: unknown) => {
        if (ticket !== generation.current) return;
        setBusy(false);
        setError(uploadError(e instanceof AvatarError ? e.code : 'unreadable'));
      });
  };

  const errorId = `${groupId}-error`;
  return (
    <div className="pj-field">
      <span id={groupId} className="pj-field__label">
        {t('Profile picture')}
      </span>
      <div className="pj-avatarpicker">
        <Avatar name={name} src={choice.kind === 'initials' ? null : choice.src} onImageError={() => { select('initials'); setError(t('That picture could not be loaded. Initials are used instead.')); }} />
        <div className="pj-avatarpicker__controls">
          <div role="radiogroup" aria-labelledby={groupId} className="pj-segments">
            {MODES.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                tabIndex={mode === m ? 0 : -1}
                onKeyDown={(event) => {
                  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
                  if (step === 0) return;
                  event.preventDefault();
                  const next = MODES[(MODES.indexOf(m) + step + MODES.length) % MODES.length];
                  if (next === undefined) return;
                  select(next);
                  const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]');
                  radios?.[MODES.indexOf(next)]?.focus();
                }}
                className="pj-segment"
                data-active={mode === m ? 'true' : undefined}
                onClick={() => {
                  select(m);
                }}
              >
                {label(m)}
              </button>
            ))}
          </div>
          {mode === 'gravatar' && (
            <div className="pj-field__row">
              <input
                className="pj-input"
                type="email"
                value={email}
                aria-label={t('Email for Gravatar')}
                aria-describedby={`${groupId}-gravatar-hint`}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    applyGravatar();
                  }
                }}
              />
              <Button size="sm" onClick={applyGravatar} loading={busy} disabled={email.trim() === ''}>
                {t('Use Gravatar', { ns: 'buttons' })}
              </Button>
            </div>
          )}
          {mode === 'gravatar' && (
            <p id={`${groupId}-gravatar-hint`} className="pj-field__hint">
              {t('Only a hash of your address is used. It is part of your picture link, which the other participants can see.')}
            </p>
          )}
          {mode === 'url' && (
            <div className="pj-field__row">
              <input
                className="pj-input"
                type="url"
                value={url}
                aria-label={t('Image address')}
                placeholder="https://"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    applyUrl();
                  }
                }}
              />
              <Button size="sm" onClick={applyUrl} disabled={url.trim() === ''}>
                {t('Use image', { ns: 'buttons' })}
              </Button>
            </div>
          )}
          {mode === 'upload' && (
            <div className="pj-field__row">
              <input
                className="pj-input pj-input--file"
                type="file"
                accept={ACCEPT}
                aria-label={t('Picture file')}
                onChange={(event) => {
                  onFile(event.currentTarget);
                }}
              />
              {busy && <Spinner />}
            </div>
          )}
          {error !== null && (
            <p id={errorId} className="pj-field__error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
