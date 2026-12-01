import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setVoice } from '../../app/services';
import { resetI18n } from '../../i18n';
import { YouSay } from './YouSay';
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

const banner = (text: string, tone: 'ok' | 'unavailable' | 'failed' | 'ask' | 'error', seq = 1) => ({ banner: { seq, text, tone, detail: null as string | null } });

describe('YouSay', () => {
  it('has its live region from the start, empty, so that the first banner is announced', () => {
    render(<YouSay />);
    const region = screen.getByTestId('voice-say');
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
  });

  it('shows what was heard, in the same region, and clears with the banner', () => {
    render(<YouSay />);
    const region = screen.getByTestId('voice-say');
    putVoice(banner('mute me', 'ok'));
    expect(region.textContent).toBe('You say: “mute me”');
    putVoice({ banner: null });
    expect(region.textContent).toBe('');
    expect(screen.getByTestId('voice-say')).toBe(region);
  });

  it('says so when the command was heard but is not available here, or failed', () => {
    render(<YouSay />);
    putVoice(banner('open whiteboard', 'unavailable'));
    expect(screen.getByTestId('voice-say').textContent).toContain('Not available here');
    putVoice(banner('camera on', 'failed', 2));
    expect(screen.getByTestId('voice-say').textContent).toContain('Could not do that');
    expect(document.querySelector('.ae-voice-say__pill')?.getAttribute('data-tone')).toBe('failed');
  });

  it('a transcript is text, never markup', () => {
    render(<YouSay />);
    putVoice(banner('<img src=x onerror=alert(1)> & <b>bold</b>', 'ok'));
    expect(document.querySelector('.ae-voice-say img')).toBeNull();
    expect(document.querySelector('.ae-voice-say b')).toBeNull();
    expect(screen.getByTestId('voice-say').textContent).toBe('You say: “<img src=x onerror=alert(1)> & <b>bold</b>”');
  });

  it('the leave question is the dialog\'s, not the banner\'s', () => {
    render(<YouSay />);
    putVoice({ ...banner('leave the room', 'ask'), leavePending: true });
    expect(screen.getByTestId('voice-say').textContent).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a stopped recogniser is an alert with the reason, which stays until it is dismissed', async () => {
    render(<YouSay />);
    putVoice(banner('not-allowed', 'error'));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Voice commands stopped: the microphone or speech recognition is blocked for this page');
    expect(screen.getByTestId('voice-say').textContent).toBe('');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(api.calls).toEqual([{ name: 'dismissBanner', args: [] }]);
  });

  it.each([
    ['service-not-allowed', 'the speech recognition service is not allowed'],
    ['language-not-supported', 'this browser cannot recognise this language'],
    ['unavailable', 'the speech recogniser is not available'],
    ['network', 'the speech recogniser is not available'],
  ])('error %s reads "%s"', (code, reason) => {
    render(<YouSay />);
    putVoice(banner(code, 'error'));
    expect(screen.getByRole('alert').textContent).toContain(reason);
  });

  it('a failure of the captions\' language names it, with the label of the catalogue when it has one, else the tag', () => {
    render(<YouSay />);
    putVoice({ banner: { seq: 1, text: 'language-not-supported', tone: 'error', detail: 'fr-FR' } });
    const text = screen.getByRole('alert').textContent;
    expect(text).toMatch(/the live captions are using .+, which this browser cannot recognise/);
    expect(text).not.toContain('fr-FR');
    expect(text).not.toContain('this browser cannot recognise this language');
    putVoice({ banner: { seq: 2, text: 'language-not-supported', tone: 'error', detail: 'xx-YY' } });
    expect(screen.getByRole('alert').textContent).toContain('the live captions are using xx-YY, which this browser cannot recognise');
  });

  it('the other failures never name the captions', () => {
    render(<YouSay />);
    putVoice({ banner: { seq: 1, text: 'not-allowed', tone: 'error', detail: 'fr-FR' } });
    expect(screen.getByRole('alert').textContent).not.toContain('captions');
  });

  it('a new banner replaces the old one in place (keyed on its sequence)', () => {
    render(<YouSay />);
    putVoice(banner('mute me', 'ok', 1));
    const first = document.querySelector('.ae-voice-say__pill');
    act(() => {
      putVoice(banner('camera on', 'ok', 2));
    });
    expect(document.querySelector('.ae-voice-say__pill')).not.toBe(first);
    expect(screen.getByTestId('voice-say').textContent).toBe('You say: “camera on”');
  });
});
