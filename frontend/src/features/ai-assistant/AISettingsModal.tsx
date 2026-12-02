import { useEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { aiStore, useAIStore } from '../../store/aiStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Tab, TabList, TabPanel, Tabs } from '../../ui/Tabs';
import { CustomEndpointTab } from './CustomEndpointTab';
import { GenerationParams } from './GenerationParams';
import { MeetingInstructions } from './MeetingInstructions';
import { ServerProvidersTab } from './ServerProvidersTab';
import { clearTypedKey, currentKey } from './keyDraft';
import { sameDraft, type AIDraft } from './draft';
import { checkByokUrl, PRESETS } from './presets';
import { loadAIConfig } from './runner';
import './ai.css';

/** True in an iframe (the embed): the host page is another trust domain and storage there is partitioned, so the key is never persisted. */
export function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true; // a cross-origin parent throws on access: that is a frame
  }
}

export function initialDraft(): AIDraft {
  const s = aiStore.getState();
  const providerId = s.selected.providerId ?? s.config.defaultProviderId ?? s.providers[0]?.id ?? null;
  const provider = s.providers.find((p) => p.id === providerId);
  const model = s.selected.providerId === providerId && s.selected.model ? s.selected.model : (provider?.defaultModel ?? '');
  const baseUrl = s.byok?.baseUrl ?? '';
  const preset = PRESETS.find((p) => p.baseUrl !== '' && p.baseUrl === baseUrl);
  return {
    source: s.source === 'custom' && s.config.byokPolicy.enabled ? 'custom' : 'server',
    providerId,
    model,
    params: { ...s.params },
    instructions: s.meetingInstructions,
    byok: { presetId: preset?.id ?? (baseUrl === '' ? null : 'custom'), baseUrl, keyTouched: false, model: s.byok?.model ?? '', remember: s.byokRemembered && !isFramed() },
  };
}

export interface AISettingsModalProps {
  onClose: () => void;
}

/**
 * The assistant's settings ([03] 6.2): a dialog with the tabs "Server providers" / "Custom endpoint" (only when the operator allows BYOK), the
 * generation parameters and the meeting instructions. Everything is a draft until Save; Escape or Cancel with unsaved changes asks first.
 * Keyboard: the dialog traps focus, the tabs follow the WAI-ARIA pattern (Left/Right/Home/End), focus returns to the gear that opened it.
 */
export function AISettingsModal({ onClose }: AISettingsModalProps) {
  const { t, translateError } = useI18n();
  const config = useAIStore((s) => s.config);
  const providers = useAIStore((s) => s.providers);
  const hasKey = useAIStore((s) => s.hasByokKey);
  const keyHint = useAIStore((s) => s.byokKeyHint);
  const [draft, setDraft] = useState<AIDraft>(initialDraft);
  const initial = useRef<AIDraft>(draft);
  const [error, setError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const framed = isFramed();

  useEffect(() => {
    aiStore.getState().setTest({ status: 'idle' });
    void loadAIConfig();
    return () => {
      clearTypedKey(); // the typed key does not outlive the dialog
    };
  }, []);
  // the first load of the providers fills the choice, which is not an edit of the user
  useEffect(() => {
    if (config.loadState === 'ready' && initial.current.providerId === null && sameDraft(draft, initial.current)) {
      const fresh = initialDraft();
      initial.current = fresh;
      setDraft(fresh);
    }
  }, [config.loadState]); // eslint-disable-line react-hooks/exhaustive-deps -- only the load decides

  const dirty = !sameDraft(draft, initial.current);
  const patch = (p: Partial<AIDraft>): void => {
    setError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const patchByok = (p: Partial<AIDraft['byok']>): void => {
    setError(null);
    setDraft((d) => ({ ...d, byok: { ...d.byok, ...p } }));
  };
  const requestClose = (): void => {
    if (dirty) setDiscarding(true);
    else onClose();
  };

  const save = (): void => {
    const st = aiStore.getState();
    if (draft.source === 'custom') {
      const b = draft.byok;
      if (checkByokUrl(b.baseUrl, config.byokPolicy) !== null) {
        setError(t('Enter a valid address for the endpoint', { ns: 'labels' }));
        return;
      }
      if (b.model.trim() === '') {
        setError(t('Choose or type the model of the endpoint', { ns: 'labels' }));
        return;
      }
      if (!st.setByok({ baseUrl: b.baseUrl.trim(), model: b.model.trim(), temperature: draft.params.temperature }, { allowHttp: config.byokPolicy.allowHttp })) {
        setError(t('This address cannot be used', { ns: 'labels' }));
        return;
      }
      const key = b.keyTouched ? currentKey() : aiStore.getByokKey();
      st.setByokKey(key, b.remember && !framed && b.baseUrl.trim().toLowerCase().startsWith('https:'));
    } else if (draft.providerId !== null) {
      st.select(draft.providerId, draft.model);
    }
    st.setSource(draft.source);
    st.setParams(draft.params);
    st.setMeetingInstructions(draft.instructions);
    onClose();
  };

  const forget = (): void => {
    aiStore.getState().forgetByok();
    clearTypedKey();
    initial.current = { ...initial.current, source: 'server', byok: { presetId: null, baseUrl: '', keyTouched: false, model: '', remember: false } };
    setDraft((d) => ({ ...d, source: 'server', byok: { presetId: null, baseUrl: '', keyTouched: false, model: '', remember: false } }));
  };

  let body: React.ReactNode;
  if (config.loadState === 'error') {
    body = (
      <div className="ae-ai__empty" role="alert">
        <p>{translateError(config.errorCode ?? 'internal')}</p>
        <Button size="sm" onClick={() => { void loadAIConfig(true); }}>
          {t('Retry', { ns: 'buttons' })}
        </Button>
      </div>
    );
  } else if (config.loadState === 'ready' && !config.enabled) {
    body = <p className="ae-ai__empty">{t('AI features are disabled on this server', { ns: 'labels' })}</p>;
  } else {
    const custom = config.byokPolicy.enabled;
    body = (
      <>
        <Tabs
          value={draft.source}
          onValueChange={(v) => {
            patch({ source: v === 'custom' ? 'custom' : 'server' });
          }}
        >
          <TabList label={t('Where the answers come from', { ns: 'labels' })}>
            <Tab value="server">{t('Server providers', { ns: 'labels' })}</Tab>
            {custom && <Tab value="custom">{t('Custom endpoint', { ns: 'labels' })}</Tab>}
          </TabList>
          <TabPanel value="server">
            <ServerProvidersTab providers={providers} draft={draft} onChange={patch} />
          </TabPanel>
          {custom && (
            <TabPanel value="custom">
              <CustomEndpointTab
                draft={draft}
                onChange={patchByok}
                savedKeyHint={hasKey ? keyHint : null}
                framed={framed}
                onForget={forget}
              />
            </TabPanel>
          )}
        </Tabs>
        <GenerationParams
          value={draft.params}
          onChange={(p) => {
            patch({ params: { ...draft.params, ...p } });
          }}
        />
        <MeetingInstructions
          value={draft.instructions}
          onChange={(instructions) => {
            patch({ instructions });
          }}
        />
      </>
    );
  }

  const usable = config.loadState === 'ready' && config.enabled;
  return (
    <Dialog
      open
      onClose={requestClose}
      title={t('Assistant settings', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      size="lg"
      className="ae-ai__modal"
      footer={
        <>
          <Button variant="ghost" onClick={requestClose}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button variant="primary" onClick={save} disabled={!usable || !dirty}>
            {t('Save', { ns: 'buttons' })}
          </Button>
        </>
      }
    >
      {body}
      {error !== null && (
        <p className="ae-ai__note" data-kind="error" role="alert">
          {error}
        </p>
      )}
      {discarding && (
        <div className="ae-ai__notice" role="alertdialog" aria-label={t('Discard the changes?', { ns: 'dialogs' })}>
          <p>{t('You have unsaved changes. Discard them?', { ns: 'dialogs' })}</p>
          <div className="ae-ai__actions">
            <Button size="sm" variant="danger" onClick={onClose}>
              {t('Discard', { ns: 'buttons' })}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setDiscarding(false);
              }}
            >
              {t('Keep editing', { ns: 'buttons' })}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
