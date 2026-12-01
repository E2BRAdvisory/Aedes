import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setCaptions } from '../../app/services';
import { resetI18n } from '../../i18n';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { CaptionsStartDialog, openCaptionsStart } from './StartDialog';
import { fakeCaptions, resetCaptionsState, type FakeCaptions } from './testing';

let api: FakeCaptions;
const setup = (role: 'guest' | 'presenter' | 'host' = 'guest', supported = true, whisper = false): void => {
  resetCaptionsState(role);
  api = fakeCaptions({ supported, whisper });
  setCaptions(api);
};
beforeEach(() => {
  setup();
});
afterEach(() => {
  cleanup();
  resetI18n();
  setCaptions(null);
});

const open = (): void => {
  act(() => {
    openCaptionsStart();
  });
};
const isOpen = (): boolean => collabStore.getState().captions.startOpen;

describe('CaptionsStartDialog: a guest captions only their own voice', () => {
  it('is closed until opened; the language starts at the browser\'s', () => {
    render(<CaptionsStartDialog />);
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    expect(screen.getByRole('dialog', { name: 'Live captions' })).toBeTruthy();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Spoken language' }).value).toBe('it-IT');
    expect(screen.queryByRole('group')).toBeNull(); // no "who": a guest cannot ask the room
  });

  it('offers the 36 languages of the catalogue', () => {
    render(<CaptionsStartDialog />);
    open();
    expect(screen.getByRole('combobox', { name: 'Spoken language' }).querySelectorAll('option')).toHaveLength(36);
  });

  it('starts the local captions in the chosen language and closes', async () => {
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Spoken language' }), 'de-DE');
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'startLocal', args: ['de-DE', {}] }]);
    expect(isOpen()).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('with the microphone off asks once, then starts with the confirmation', async () => {
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    api.answer = { ok: false, code: 'mic_off' };
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(screen.getByRole('alertdialog', { name: 'Your microphone is off' })).toBeTruthy();
    expect(isOpen()).toBe(true);
    api.answer = { ok: true };
    await user.click(screen.getByRole('button', { name: 'Start anyway' }));
    expect(api.calls.map((c) => c.args)).toEqual([['it-IT', {}], ['it-IT', { micOffConfirmed: true }]]);
    expect(isOpen()).toBe(false);
  });

  it('"Back" from the confirmation returns to the form with the choices kept', async () => {
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Spoken language' }), 'fr-FR');
    api.answer = { ok: false, code: 'mic_off' };
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Spoken language' }).value).toBe('fr-FR');
  });

  it('a refusal stays in the dialog as an alert', async () => {
    render(<CaptionsStartDialog />);
    open();
    api.answer = { ok: false, code: 'invalid_language' };
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose a language from the list.');
    expect(isOpen()).toBe(true);
  });

  it('Cancel and Escape close without starting; the choices do not survive the dialog', async () => {
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Spoken language' }), 'de-DE');
    await user.keyboard('{Escape}');
    expect(isOpen()).toBe(false);
    open();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Spoken language' }).value).toBe('it-IT');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(isOpen()).toBe(false);
    expect(api.calls).toEqual([]);
  });

  it('a browser that cannot recognise speech is told so and there is nothing to start', () => {
    setup('guest', false);
    render(<CaptionsStartDialog />);
    open();
    expect(screen.getByText('This browser cannot recognise speech, so it cannot caption your voice.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start captions' })).toBeNull();
  });
});

describe('CaptionsStartDialog: a presenter can ask the room', () => {
  it('defaults to everyone, asks the room in the chosen language, and the dialog closes', async () => {
    setup('presenter');
    render(<CaptionsStartDialog />);
    open();
    const group = screen.getByRole('group', { name: 'Who is captioned' });
    expect((group.querySelector('input:checked') as HTMLInputElement).parentElement?.textContent).toContain('Everyone in the room');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'requestStart', args: ['it-IT', {}] }]);
    expect(isOpen()).toBe(false);
  });

  it('"Only me" captions just the presenter, without asking anybody', async () => {
    setup('host');
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Only me' }));
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'startLocal', args: ['it-IT', {}] }]);
  });

  it('the radio group is reachable and operable by keyboard', async () => {
    setup('host');
    render(<CaptionsStartDialog />);
    open();
    const everyone = screen.getByRole('radio', { name: /Everyone in the room/ });
    everyone.focus();
    await userEvent.setup().keyboard('{ArrowDown}');
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Only me' }).checked).toBe(true);
  });

  it('in a browser that cannot recognise speech the presenter can still ask the others, and is told why there is no choice', async () => {
    setup('presenter', false);
    render(<CaptionsStartDialog />);
    open();
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByText('This browser cannot caption your own voice, but the captions can be asked of the others.')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls.map((c) => c.name)).toEqual(['requestStart']);
  });

  it('a request refused by the hub is reported in the dialog', async () => {
    setup('presenter');
    render(<CaptionsStartDialog />);
    open();
    api.answer = { ok: false, code: 'forbidden' };
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(isOpen()).toBe(true);
  });
});

describe('CaptionsStartDialog: the recognition engine (Web Speech or Whisper)', () => {
  it('offers no choice when only one engine is available: a plain Web Speech dialog, as before', () => {
    render(<CaptionsStartDialog />);
    open();
    expect(screen.queryByRole('group', { name: 'Recognition engine' })).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('which may send your voice to its own speech service');
  });

  it('with both engines the user chooses; Web Speech is the default and Whisper is sent as the engine', async () => {
    setup('guest', true, true);
    render(<CaptionsStartDialog />);
    open();
    const group = screen.getByRole('group', { name: 'Recognition engine' });
    expect(group).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Browser speech recognition' }).checked).toBe(true);
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Server transcription (Whisper)' }));
    // the privacy text follows the choice: the voice goes to THIS server
    expect(screen.getByRole('dialog').textContent).toContain('sent to this server');
    expect(screen.getByRole('dialog').textContent).not.toContain('its own speech service');
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'startLocal', args: ['it-IT', { engine: 'whisper' }] }]);
    expect(isOpen()).toBe(false);
  });

  it('the engine radios are operable by keyboard', async () => {
    setup('guest', true, true);
    render(<CaptionsStartDialog />);
    open();
    screen.getByRole('radio', { name: 'Browser speech recognition' }).focus();
    await userEvent.setup().keyboard('{ArrowDown}');
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Server transcription (Whisper)' }).checked).toBe(true);
  });

  it('a browser without a recogniser can still caption through Whisper (no group, no "cannot recognise" notice)', async () => {
    setup('guest', false, true);
    render(<CaptionsStartDialog />);
    open();
    expect(screen.queryByText('This browser cannot recognise speech, so it cannot caption your voice.')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Recognition engine' })).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('sent to this server');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'startLocal', args: ['it-IT', { engine: 'whisper' }] }]);
  });

  it('a server that switches Web Speech off leaves Whisper alone', () => {
    setup('guest', true, true);
    act(() => {
      roomStore.setState({ serverInfo: { features: { captions: { webSpeech: false, whisper: { enabled: true, segmentSeconds: 3 } } } } as never });
    });
    render(<CaptionsStartDialog />);
    open();
    expect(screen.queryByRole('group', { name: 'Recognition engine' })).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('sent to this server');
  });

  it('a presenter who asks the room with Whisper sends the engine along', async () => {
    setup('presenter', true, true);
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Server transcription (Whisper)' }));
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(api.calls).toEqual([{ name: 'requestStart', args: ['it-IT', { engine: 'whisper' }] }]);
  });

  it('the microphone confirmation keeps the engine', async () => {
    setup('guest', true, true);
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Server transcription (Whisper)' }));
    api.answer = { ok: false, code: 'mic_off' };
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    api.answer = { ok: true };
    await user.click(screen.getByRole('button', { name: 'Start anyway' }));
    expect(api.calls.map((c) => c.args)).toEqual([['it-IT', { engine: 'whisper' }], ['it-IT', { engine: 'whisper', micOffConfirmed: true }]]);
  });

  it('an engine refusal is shown as an alert', async () => {
    setup('guest', true, true);
    render(<CaptionsStartDialog />);
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Server transcription (Whisper)' }));
    api.answer = { ok: false, code: 'engine_unavailable' };
    await user.click(screen.getByRole('button', { name: 'Start captions' }));
    expect(screen.getByRole('alert').textContent).toBe('This recognition engine is not available in this browser.');
  });

  describe('in a room sealed with #clavis', () => {
    const features = { webSpeech: true, whisper: { enabled: true, segmentSeconds: 3 } };
    const sealed = (): void => {
      api.e2eeNow = true;
      api.whisperNow = false; // the facade turns Whisper off there
      act(() => {
        roomStore.setState({ serverInfo: { features: { captions: features } } as never });
      });
    };

    it('shows Whisper disabled, with the reason attached to it, and starts with Web Speech', async () => {
      setup('guest', true, true);
      sealed();
      render(<CaptionsStartDialog />);
      open();
      const whisper = screen.getByRole<HTMLInputElement>('radio', { name: 'Server transcription (Whisper)' });
      expect(whisper.disabled).toBe(true);
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Browser speech recognition' }).checked).toBe(true);
      expect(whisper.getAttribute('aria-describedby')).toBeTruthy();
      expect(document.getElementById(whisper.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.');
      await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
      expect(api.calls).toEqual([{ name: 'startLocal', args: ['it-IT', {}] }]);
    });

    it('a browser that can only use Whisper gets the reason and nothing to start', () => {
      setup('guest', false, true);
      sealed();
      render(<CaptionsStartDialog />);
      open();
      expect(screen.getByText('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start captions' })).toBeNull();
    });

    it('no explanation when the server does not offer Whisper at all', () => {
      setup('guest', true, false);
      api.e2eeNow = true;
      act(() => {
        roomStore.setState({ serverInfo: { features: { captions: { webSpeech: true, whisper: { enabled: false, segmentSeconds: 0 } } } } as never });
      });
      render(<CaptionsStartDialog />);
      open();
      expect(screen.queryByText('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.')).toBeNull();
      expect(screen.queryByRole('group', { name: 'Recognition engine' })).toBeNull();
    });

    it('a Whisper choice made before the key arrived falls back to Web Speech when it does', async () => {
      setup('guest', true, true);
      act(() => {
        roomStore.setState({ serverInfo: { features: { captions: features } } as never });
      });
      render(<CaptionsStartDialog />);
      open();
      const user = userEvent.setup();
      await user.click(screen.getByRole('radio', { name: 'Server transcription (Whisper)' }));
      api.e2eeNow = true;
      api.whisperNow = false;
      act(() => {
        roomStore.getState().setClavis({ enabled: true, fingerprint: 'aaaa bbbb cccc dddd' });
      });
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Browser speech recognition' }).checked).toBe(true);
      await user.click(screen.getByRole('button', { name: 'Start captions' }));
      expect(api.calls).toEqual([{ name: 'startLocal', args: ['it-IT', {}] }]);
    });

    it('a refusal with the e2ee code is shown in the dialog', async () => {
      setup('guest', true, true);
      render(<CaptionsStartDialog />);
      open();
      api.answer = { ok: false, code: 'engine_e2ee' };
      await userEvent.setup().click(screen.getByRole('button', { name: 'Start captions' }));
      expect(screen.getByRole('alert').textContent).toBe('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.');
    });
  });
});
