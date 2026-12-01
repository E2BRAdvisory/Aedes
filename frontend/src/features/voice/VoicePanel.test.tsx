import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setVoice } from '../../app/services';
import { resetI18n } from '../../i18n';
import { uiStore } from '../../store/uiStore';
import { PANEL_VOICE } from './actions';
import { VoicePanel, openVoicePanel } from './VoicePanel';
import { fakeVoice, putVoice, resetVoiceState, type FakeVoice } from './testing';

let api: FakeVoice;
beforeEach(() => {
  resetVoiceState();
  api = fakeVoice();
  setVoice(api);
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetVoiceState();
});

const open = (): void => {
  act(() => {
    openVoicePanel();
  });
};
const sw = (): HTMLElement => screen.getByRole('switch', { name: 'Listen for voice commands' });

describe('VoicePanel', () => {
  it('shows nothing until it is opened, then a dialog that Escape closes', async () => {
    render(<VoicePanel />);
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    expect(screen.getByRole('dialog', { name: 'Voice commands' })).toBeTruthy();
    expect(uiStore.getState().panels).toContain(PANEL_VOICE);
    await userEvent.setup().keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uiStore.getState().panels).not.toContain(PANEL_VOICE);
  });

  it('says, next to the switch, that the browser may send the voice to its own service and that only a live microphone is heard', () => {
    render(<VoicePanel />);
    open();
    expect(screen.getByText(/may send your voice to its own speech service/)).toBeTruthy();
    expect(screen.getByText(/only while your microphone is on/)).toBeTruthy();
    expect(sw().getAttribute('aria-checked')).toBe('false');
  });

  it('the switch is what turns the listening on and off, from the user\'s click', async () => {
    render(<VoicePanel />);
    open();
    const user = userEvent.setup();
    await user.click(sw());
    expect(api.calls).toEqual([{ name: 'enable', args: [] }]);
    putVoice({ enabled: true, status: 'listening' });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Listening for commands.');
    await user.click(sw());
    expect(api.calls.at(-1)).toEqual({ name: 'disable', args: [] });
  });

  it('is by keyboard: the switch takes Space', async () => {
    render(<VoicePanel />);
    open();
    sw().focus();
    await userEvent.setup().keyboard(' ');
    expect(api.calls).toEqual([{ name: 'enable', args: [] }]);
  });

  it('says what is going on: waiting for the microphone, a failure, no recogniser', () => {
    render(<VoicePanel />);
    open();
    putVoice({ enabled: true, status: 'needs-mic' });
    expect(screen.getByRole('status').textContent).toBe('Waiting for your microphone: voice commands listen only while it is on.');
    putVoice({ enabled: false, status: 'error', error: 'not-allowed' });
    expect(screen.getByRole('status').textContent).toContain('the microphone or speech recognition is blocked for this page');
    expect(screen.getByRole('status').getAttribute('data-tone')).toBe('error');
    expect(sw().getAttribute('aria-checked')).toBe('false');
  });

  it('the panel names the captions\' language when it is the one that failed', () => {
    render(<VoicePanel />);
    open();
    putVoice({ enabled: false, status: 'error', error: 'language-not-supported', errorLang: 'xx-YY' });
    expect(screen.getByRole('status').textContent).toContain('the live captions are using xx-YY, which this browser cannot recognise');
    putVoice({ errorLang: null });
    expect(screen.getByRole('status').textContent).toContain('this browser cannot recognise this language');
  });

  it('a browser without a recogniser: the switch is disabled and the panel says why', () => {
    api.supportedNow = false;
    render(<VoicePanel />);
    open();
    expect((sw() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('This browser cannot recognise speech, so voice commands are not available.');
  });

  it('the command language is a select of the ten languages by their own names; choosing one calls setLanguage', async () => {
    render(<VoicePanel />);
    open();
    const select = screen.getByRole('combobox', { name: 'Command language' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['English', 'Italiano', 'Español', 'Français', 'Deutsch', 'Português', 'Русский', '中文', '日本語', 'العربية']);
    await userEvent.setup().selectOptions(select, 'it');
    expect(api.calls).toEqual([{ name: 'setLanguage', args: ['it'] }]);
  });

  it('lists what can be said in the command language, by group, with the language and the direction set', () => {
    render(<VoicePanel />);
    open();
    expect(screen.getByRole('region', { name: 'Panels' })).toBeTruthy();
    expect(screen.getByText('open chat')).toBeTruthy();
    putVoice({ lang: 'it' });
    expect(screen.getByText('apri la chat')).toBeTruthy();
    expect(screen.queryByText('open chat')).toBeNull();
    const list = screen.getByText('apri la chat').closest('[lang]');
    expect(list?.getAttribute('lang')).toBe('it');
    expect(list?.getAttribute('dir')).toBe('ltr');
    putVoice({ lang: 'ar' });
    const ar = screen.getByText('افتح الدردشة').closest('[lang]');
    expect(ar?.getAttribute('lang')).toBe('ar');
    expect(ar?.getAttribute('dir')).toBe('rtl');
  });

  it('lists all 64 commands, one line each', () => {
    render(<VoicePanel />);
    open();
    expect(document.querySelectorAll('.ae-voice-panel__phrase')).toHaveLength(64);
  });

  it('tells when the captions hold the recogniser in another language', () => {
    render(<VoicePanel />);
    open();
    expect(screen.queryByText(/live captions are using/)).toBeNull();
    putVoice({ overridden: true, engineLang: 'fr-FR' });
    expect(screen.getByText(/The live captions are using fr-FR: until they stop, commands are heard in that language\./)).toBeTruthy();
  });

  it('tells that leaving asks first', () => {
    render(<VoicePanel />);
    open();
    expect(screen.getByText('Leaving asks you to confirm: say yes or no, or use the buttons.')).toBeTruthy();
  });
});
