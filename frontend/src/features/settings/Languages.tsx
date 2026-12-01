import { useState } from 'react';

import { SUPPORTED_LANGUAGES, readLanguageOverride, writeLanguageOverride } from '../../i18n';
import { useI18n } from '../../i18n/react';
import { settingsStore } from '../../store/settingsStore';
import { Select } from '../../ui';
import { announce } from '../../ui/announcer';
import { SettingsRow, SettingsSection } from './fields';

const AUTO = 'auto';

/** The name of a language in that language itself (the code when the browser does not know it). */
export function nativeLanguageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code);
    return name === undefined || name === '' ? code : name;
  } catch {
    return code;
  }
}

/**
 * Settings tab "Languages": the language of the interface. Only languages that have a translation are offered, each named in
 * itself. "Automatic" follows the browser and clears the saved choice (it takes effect at the next start); a language applies
 * at once and is remembered in this browser.
 */
export function LanguageSettings() {
  const { t, language, changeLanguage } = useI18n();
  const [choice, setChoice] = useState<string>(() => {
    const saved = readLanguageOverride();
    return saved !== null && SUPPORTED_LANGUAGES.includes(saved) ? saved : AUTO;
  });

  const pick = (value: string): void => {
    setChoice(value);
    if (value === AUTO) {
      writeLanguageOverride(null);
      settingsStore.getState().set('language', null);
      announce(t('The language follows your browser from the next start.', { ns: 'toasts' }));
      return;
    }
    settingsStore.getState().set('language', value);
    void changeLanguage(value, { persist: true });
  };

  const options = [
    { value: AUTO, label: t('Automatic (browser language)', { ns: 'labels' }) },
    ...SUPPORTED_LANGUAGES.map((code) => ({ value: code, label: nativeLanguageName(code) })),
  ];

  return (
    <div className="st-panel">
      <SettingsSection id="languages" title={t('Interface language', { ns: 'labels' })} hint={t('Only languages that have a translation are listed.', { ns: 'labels' })}>
        <SettingsRow label={t('Language', { ns: 'labels' })} hint={t('In use: {{name}}', { ns: 'labels', vars: { name: nativeLanguageName(language) } })}>
          <Select label={t('Language', { ns: 'labels' })} value={choice} options={options} onValueChange={pick} />
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}
