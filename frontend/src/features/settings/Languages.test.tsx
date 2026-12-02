// P5-T22: the Languages tab.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LANGUAGE_OVERRIDE_KEY, SUPPORTED_LANGUAGES, getI18n, initI18n, t } from '../../i18n';
import { diskLoader } from '../../../scripts/i18n-disk.mjs';
import { settingsStore } from '../../store/settingsStore';
import { LanguageSettings, nativeLanguageName } from './Languages';
import { loadEnglish, resetSettingsState } from './testing';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish(localStorage);
});
afterEach(() => {
  cleanup();
  resetSettingsState();
});

const select = (): HTMLSelectElement => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Language' });

describe('LanguageSettings with the real language files', () => {
  // the label of the field is translated too: once the language changes, the only combobox is found by role alone
  const anySelect = (): HTMLSelectElement => screen.getByRole<HTMLSelectElement>('combobox');

  it('switches the interface to Arabic: texts translated, <html dir> right-to-left, the choice remembered; then back to German', async () => {
    const user = userEvent.setup();
    const root = document.documentElement;
    await initI18n({ supported: SUPPORTED_LANGUAGES, storage: localStorage, search: '', languages: [], root, loader: diskLoader() });
    try {
      render(<LanguageSettings />);
      await user.selectOptions(select(), 'ar');
      await waitFor(() => {
        expect(getI18n()?.language).toBe('ar');
      });
      expect(root.getAttribute('dir')).toBe('rtl');
      expect(root.getAttribute('lang')).toBe('ar');
      expect(localStorage.getItem(LANGUAGE_OVERRIDE_KEY)).toBe('ar');
      expect(t('Settings', { ns: 'buttons' })).toBe('الإعدادات');
      await user.selectOptions(anySelect(), 'de');
      await waitFor(() => {
        expect(getI18n()?.language).toBe('de');
      });
      expect(root.getAttribute('dir')).toBe('ltr');
      expect(t('Settings', { ns: 'buttons' })).toBe('Einstellungen');
    } finally {
      root.removeAttribute('dir');
      root.removeAttribute('lang');
    }
  }, 30_000);
});

describe('LanguageSettings', () => {
  it('offers Automatic and the languages that have a translation, each in its own name', () => {
    render(<LanguageSettings />);
    expect(Array.from(select().options).map((o) => [o.value, o.textContent])).toEqual([
      ['auto', 'Automatic (browser language)'],
      ...SUPPORTED_LANGUAGES.map((code) => [code, nativeLanguageName(code)]),
    ]);
    expect(SUPPORTED_LANGUAGES).toHaveLength(27);
    expect(nativeLanguageName('ar')).toBe('العربية');
    expect(nativeLanguageName('ja')).toBe('日本語');
    expect(screen.getByText('In use: English')).toBeTruthy();
  });

  it('starts on Automatic without a saved choice, and on the saved language with one', () => {
    render(<LanguageSettings />);
    expect(select().value).toBe('auto');
    cleanup();
    localStorage.setItem(LANGUAGE_OVERRIDE_KEY, 'en');
    render(<LanguageSettings />);
    expect(select().value).toBe('en');
  });

  it('ignores a saved language that has no translation', () => {
    localStorage.setItem(LANGUAGE_OVERRIDE_KEY, 'xx');
    render(<LanguageSettings />);
    expect(select().value).toBe('auto');
  });

  it('choosing a language applies it, remembers it in the browser and in the settings', async () => {
    const user = userEvent.setup();
    render(<LanguageSettings />);
    await user.selectOptions(select(), 'en');
    await waitFor(() => {
      expect(localStorage.getItem(LANGUAGE_OVERRIDE_KEY)).toBe('en');
    });
    expect(settingsStore.getState().language).toBe('en');
    expect(getI18n()?.language).toBe('en');
  });

  it('going back to Automatic clears the saved language and the setting', async () => {
    localStorage.setItem(LANGUAGE_OVERRIDE_KEY, 'en');
    settingsStore.getState().set('language', 'en');
    const user = userEvent.setup();
    render(<LanguageSettings />);
    await user.selectOptions(select(), 'auto');
    expect(localStorage.getItem(LANGUAGE_OVERRIDE_KEY)).toBeNull();
    expect(settingsStore.getState().language).toBeNull();
    expect(select().value).toBe('auto');
  });

  it('names a language in itself and falls back to the code', () => {
    expect(nativeLanguageName('en')).toBe('English');
    expect(nativeLanguageName('it')).toBe('italiano');
    expect(nativeLanguageName('not a code!')).toBe('not a code!');
  });
});
