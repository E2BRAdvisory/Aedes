import { useId, useMemo, useSyncExternalStore } from 'react';

import { getVoice, subscribeVoiceEngine, voiceHelp, voiceLanguages, type VoiceGroup } from '../../app/services';
import { useI18n, type UseI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { uiStore, useUIStore } from '../../store/uiStore';
import { Dialog } from '../../ui/Dialog';
import { Select } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import { PANEL_VOICE } from './actions';
import { voiceErrorText } from './errors';
import './voice.css';

/** Opens the panel (the More menu entry, and the "help" command). */
export function openVoicePanel(): void {
  uiStore.getState().open(PANEL_VOICE);
}

function groupTitle(t: UseI18n['t'], group: VoiceGroup): string {
  switch (group) {
    case 'media':
      return t('Microphone, camera, hand and leaving', { ns: 'labels' });
    case 'panels':
      return t('Panels', { ns: 'labels' });
    case 'recording':
      return t('Recording', { ns: 'labels' });
    case 'collab':
      return t('Whiteboard, documents, video and captions', { ns: 'labels' });
    case 'appearance':
      return t('Appearance', { ns: 'labels' });
    case 'preferences':
      return t('Preferences', { ns: 'labels' });
    case 'voice':
      return t('Voice commands', { ns: 'labels' });
  }
}

/**
 * The voice commands panel: the switch (the user's click is what turns the listening on), the command language, what is going on
 * (listening, waiting for the microphone, the captions holding the recogniser's language, a failure) and the list of what can be
 * said, in the command language. Mounted only while open. The privacy sentence is on the panel, next to the switch, because the
 * browser's recogniser may send the voice to its own service.
 */
export function VoicePanel() {
  const open = useUIStore((s) => s.panels.includes(PANEL_VOICE));
  const { t } = useI18n();
  return (
    <Dialog
      open={open}
      onClose={() => {
        uiStore.getState().close(PANEL_VOICE);
      }}
      title={t('Voice commands', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      size="lg"
    >
      <PanelContent />
    </Dialog>
  );
}

function PanelContent() {
  const i18n = useI18n();
  const { t } = i18n;
  const api = useSyncExternalStore(subscribeVoiceEngine, getVoice);
  const view = useCollabStore((s) => s.voice);
  const langId = useId();
  const languages = useMemo(() => voiceLanguages().map((l) => ({ value: l.id, label: l.name })), []);
  const help = useMemo(() => voiceHelp(view.lang), [view.lang]);
  const rtl = view.lang === 'ar';
  const supported = api.supported();
  const on = view.enabled && view.status !== 'error';

  let status: string;
  let tone: 'on' | 'error' | 'idle' = 'idle';
  if (!supported || view.status === 'unsupported') status = t('This browser cannot recognise speech, so voice commands are not available.', { ns: 'dialogs' });
  else if (view.status === 'listening') {
    status = t('Listening for commands.', { ns: 'dialogs' });
    tone = 'on';
  } else if (view.status === 'needs-mic') status = t('Waiting for your microphone: voice commands listen only while it is on.', { ns: 'dialogs' });
  else if (view.status === 'error') {
    status = t('Voice commands stopped: {{reason}}', { ns: 'toasts', vars: { reason: voiceErrorText(i18n, view.error ?? 'unavailable', view.errorLang) } });
    tone = 'error';
  } else status = t('Voice commands are off.', { ns: 'dialogs' });

  return (
    <>
      <p className="ae-voice-panel__text">
        {t('Say a command to control the room. Speech is recognised by your browser, which may send your voice to its own speech service. Commands are heard only while your microphone is on.', { ns: 'dialogs' })}
      </p>
      <div className="ae-voice-panel__field">
        <Switch
          checked={on}
          disabled={!supported}
          label={t('Listen for voice commands', { ns: 'labels' })}
          onCheckedChange={(next) => {
            if (next) getVoice().enable();
            else getVoice().disable();
          }}
        />
      </div>
      <p className="ae-voice-panel__status" role="status" data-tone={tone}>
        {status}
      </p>
      <div className="ae-voice-panel__field">
        <label id={langId} className="ae-voice-panel__label">
          {t('Command language', { ns: 'labels' })}
        </label>
        <Select
          labelledBy={langId}
          value={view.lang}
          options={languages}
          onValueChange={(value) => {
            const next = languages.find((l) => l.value === value);
            if (next !== undefined) getVoice().setLanguage(next.value);
          }}
        />
      </div>
      {view.overridden && view.engineLang !== null && (
        <p className="ae-voice-panel__text">
          {t('The live captions are using {{language}}: until they stop, commands are heard in that language.', { ns: 'dialogs', vars: { language: view.engineLang } })}
        </p>
      )}
      <p className="ae-voice-panel__text">{t('Leaving asks you to confirm: say yes or no, or use the buttons.', { ns: 'dialogs' })}</p>
      <div lang={view.lang} dir={rtl ? 'rtl' : 'ltr'}>
        {help.map((g) => (
          <section key={g.group} className="ae-voice-panel__group" aria-label={groupTitle(t, g.group)}>
            <h3 className="ae-voice-panel__heading" dir={i18n.dir}>
              {groupTitle(t, g.group)}
            </h3>
            <ul className="ae-voice-panel__list">
              {g.commands.map((c) => (
                <li key={c.id} className="ae-voice-panel__phrase">
                  {c.phrases[0] ?? ''}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}
