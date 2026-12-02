import { useId, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { useAIStore } from '../../store/aiStore';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Switch';
import { ByokStorageNotice } from './ByokStorageNotice';
import { ConnectionTester } from './ConnectionTester';
import { ModelSelect } from './ModelSelect';
import { PresetPicker } from './PresetPicker';
import type { AIDraft } from './draft';
import { setTypedKey, typedKeyText } from './keyDraft';
import { checkByokUrl, outsideAllowList, presetById, type PresetId } from './presets';

export interface CustomEndpointTabProps {
  draft: AIDraft;
  onChange: (patch: Partial<AIDraft['byok']>) => void;
  /** The key saved earlier (only its masked form is ever shown). */
  savedKeyHint: string | null;
  /** In an embedded page (iframe) the key is never persisted: the option is not offered. */
  framed: boolean;
  onForget: () => void;
}

/**
 * The user's own OpenAI-compatible endpoint (BYOK). The Aedes server connects to it, so `localhost` means the server. The key field is a
 * password input with a reveal toggle; the key goes only to the Aedes server, in a header, and stays in memory unless "Remember on this device".
 */
export function CustomEndpointTab({ draft, onChange, savedKeyHint, framed, onForget }: CustomEndpointTabProps) {
  const { t } = useI18n();
  const policy = useAIStore((s) => s.config.byokPolicy);
  const list = useAIStore((s) => s.modelsByProvider['custom']);
  const [reveal, setReveal] = useState(false);
  const urlId = useId();
  const keyId = useId();
  const urlNote = useId();
  const b = draft.byok;
  const problem = b.baseUrl === '' ? null : checkByokUrl(b.baseUrl, policy);
  const restricted = problem === null && b.baseUrl !== '' && outsideAllowList(b.baseUrl, policy.allowedBaseUrlPatterns);
  const problemText = (p: NonNullable<typeof problem>): string => {
    switch (p) {
      case 'required':
        return t('Enter the address of the endpoint', { ns: 'labels' });
      case 'placeholder':
        return t('Replace <host> with the address of your server', { ns: 'labels' });
      case 'scheme':
        return policy.allowHttp ? t('The address must start with https:// or http://', { ns: 'labels' }) : t('The address must start with https://', { ns: 'labels' });
      case 'userinfo':
        return t('The address cannot contain a user name or a password', { ns: 'labels' });
      case 'fragment':
        return t('The address cannot contain a # fragment', { ns: 'labels' });
      case 'invalid':
        return t('This is not a valid address', { ns: 'labels' });
    }
  };
  const pick = (id: PresetId): void => {
    const preset = presetById(id);
    onChange({ presetId: id, baseUrl: preset?.baseUrl ?? '' });
  };
  const testable = b.baseUrl !== '' && problem === null;
  // the typed key is held by keyDraft.ts (not by a prop or the draft); the field keeps only what it shows
  const [keyShown, setKeyShown] = useState(typedKeyText);
  const plainHttp = b.baseUrl.trim().toLowerCase().startsWith('http:');

  return (
    <div className="ae-ai__tab">
      <PresetPicker value={b.presetId} onPick={pick} />
      <div className="ae-ai__field">
        <label className="ae-ai__label" htmlFor={urlId}>
          {t('Base URL', { ns: 'labels' })}
        </label>
        <input
          id={urlId}
          className="ae-ai__input ae-ai__input--mono"
          type="url"
          inputMode="url"
          value={b.baseUrl}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={problem !== null || undefined}
          aria-describedby={urlNote}
          onChange={(e) => {
            onChange({ baseUrl: e.currentTarget.value, presetId: b.presetId });
          }}
        />
        <p id={urlNote} className="ae-ai__note" data-kind={problem !== null ? 'error' : undefined}>
          {problem !== null
            ? problemText(problem)
            : restricted
              ? t('The administrator limits which endpoints can be used: this one may be refused', { ns: 'labels' })
              : t('The Aedes server connects to this address. localhost means the server, not your computer.', { ns: 'labels' })}
        </p>
      </div>
      <div className="ae-ai__field">
        <label className="ae-ai__label" htmlFor={keyId}>
          {t('API key', { ns: 'labels' })}
        </label>
        <div className="ae-ai__keyrow">
          <input
            id={keyId}
            className="ae-ai__input ae-ai__input--mono"
            type={reveal ? 'text' : 'password'}
            value={keyShown}
            autoComplete="off"
            spellCheck={false}
            placeholder={savedKeyHint !== null && !b.keyTouched ? savedKeyHint : (presetById(b.presetId)?.keyHint ?? '')}
            onChange={(e) => {
              setTypedKey(e.currentTarget.value);
              setKeyShown(e.currentTarget.value);
              onChange({ keyTouched: true });
            }}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={reveal}
            onClick={() => {
              setReveal((v) => !v);
            }}
          >
            {reveal ? t('Hide', { ns: 'buttons' }) : t('Show', { ns: 'buttons' })}
          </Button>
        </div>
        <p className="ae-ai__note">
          {savedKeyHint !== null && !b.keyTouched
            ? t('A key is saved ({{hint}}). Leave the field empty to keep it.', { ns: 'labels', vars: { hint: savedKeyHint } })
            : t('Your key is sent to the Aedes server with each request and forwarded to the endpoint you entered. The server does not store it.', { ns: 'labels' })}
        </p>
      </div>
      {!framed && (
        <>
          <Switch
            checked={b.remember && !plainHttp}
            disabled={plainHttp}
            onCheckedChange={(remember) => {
              onChange({ remember });
            }}
            label={t('Remember on this device', { ns: 'labels' })}
          />
          {plainHttp && <p className="ae-ai__note">{t('A key for a plain http address is never remembered: it would be stored for an address that does not protect it.', { ns: 'labels' })}</p>}
          {b.remember && !plainHttp && <ByokStorageNotice />}
        </>
      )}
      <ConnectionTester byok={testable ? { baseUrl: b.baseUrl.trim() } : null} disabled={!testable} />
      <ModelSelect
        label={t('Model', { ns: 'labels' })}
        value={b.model}
        onChange={(model) => {
          onChange({ model });
        }}
        list={list}
        allowFree
      />
      {(savedKeyHint !== null || b.baseUrl !== '') && (
        <Button size="sm" variant="ghost" onClick={onForget}>
          {t('Forget key and endpoint', { ns: 'buttons' })}
        </Button>
      )}
    </div>
  );
}
