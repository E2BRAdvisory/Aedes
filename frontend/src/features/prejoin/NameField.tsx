import { useId, useMemo, useRef, type Ref } from 'react';

import { useI18n } from '../../i18n/react';
import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';
import { Button } from '../../ui/Button';
import { LockIcon } from '../../ui/icons';
import { mergeRefs } from '../../ui/internal/mergeRefs';
import { EmojiName } from './EmojiName'; // P6-T12

export interface NameFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** `identity.nameLocked`: the verified name cannot be changed (read-only, no random-name button). */
  locked?: boolean;
  /** Translated error; shown under the field and announced. */
  error?: string | null;
  onRandom?: () => void;
  inputRef?: Ref<HTMLInputElement>;
}

/** Display name input. The name is plain text everywhere; the server validates it again. */
export function NameField({ value, onChange, locked = false, error = null, onRandom, inputRef }: NameFieldProps) {
  const { t } = useI18n();
  const id = useId();
  const local = useRef<HTMLInputElement>(null);
  const mergedRef = useMemo(() => mergeRefs<HTMLInputElement>(local, inputRef), [inputRef]);
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [error === null ? null : errorId, locked ? hintId : null].filter((x) => x !== null).join(' ');
  return (
    <div className="pj-field">
      <label className="pj-field__label" htmlFor={id}>
        {t('Your name')}
      </label>
      <div className="pj-field__row">
        <input
          ref={mergedRef}
          id={id}
          className="pj-input"
          type="text"
          value={value}
          readOnly={locked}
          aria-readonly={locked ? true : undefined}
          aria-invalid={error === null ? undefined : true}
          aria-describedby={describedBy === '' ? undefined : describedBy}
          maxLength={DisplayNameMaxLen * 2}
          autoComplete="nickname"
          translate="no"
          spellCheck={false}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        />
        {locked ? (
          <span className="pj-field__lock" aria-hidden="true">
            <LockIcon size={16} />
          </span>
        ) : (
          <>
            <EmojiName value={value} onChange={onChange} getInput={() => local.current} />
            {onRandom !== undefined && (
              <Button size="sm" variant="ghost" onClick={onRandom}>
                {t('Random name', { ns: 'buttons' })}
              </Button>
            )}
          </>
        )}
      </div>
      {locked && (
        <p id={hintId} className="pj-field__hint">
          {t('Your name comes from your sign-in and cannot be changed.')}
        </p>
      )}
      {error !== null && (
        <p id={errorId} className="pj-field__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
