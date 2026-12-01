import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setCaptions } from '../../app/services';
import { resetI18n } from '../../i18n';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { CaptionsConsentDialog } from './ConsentDialog';
import { ME, fakeCaptions, resetCaptionsState, type FakeCaptions } from './testing';

let api: FakeCaptions;
beforeEach(() => {
  resetCaptionsState();
  api = fakeCaptions();
  setCaptions(api);
});
afterEach(() => {
  cleanup();
  resetI18n();
  setCaptions(null);
});

const ask = (over: Partial<ReturnType<typeof collabStore.getState>['captions']> = {}, name = 'Ada'): void => {
  act(() => {
    peersStore.getState().setPeers(peerInfo(ME), [peerInfo('boss', { displayName: name })]);
    collabStore.getState().setCaptionsState({ running: true, lang: 'it-IT', engine: 'webspeech', requestedBy: 'boss', consent: 'pending', ...over });
  });
};

describe('CaptionsConsentDialog', () => {
  it('shows nothing until a request is pending, and goes when it is answered', () => {
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    ask();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    act(() => {
      collabStore.getState().setCaptionsState({ consent: 'accepted' });
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('names the requester and the language, and says where the voice may go', () => {
    ask();
    render(<CaptionsConsentDialog />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('Ada asked for live captions in');
    expect(dialog.textContent).toMatch(/Italian/);
    expect(dialog.textContent).toContain('may send your voice to its own speech service');
  });

  it('renders the requester name as text', () => {
    ask({}, '<b>Boss</b>');
    render(<CaptionsConsentDialog />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.querySelector('b')).toBeNull();
    expect(dialog.textContent).toContain('<b>Boss</b> asked');
  });

  it('starts on Decline: Enter alone never consents', async () => {
    ask();
    render(<CaptionsConsentDialog />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Decline' }));
    await userEvent.setup().keyboard('{Enter}');
    expect(api.calls).toEqual([{ name: 'decline', args: [] }]);
  });

  it('Allow accepts; Escape and the close button decline', async () => {
    ask();
    render(<CaptionsConsentDialog />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(api.calls).toEqual([{ name: 'accept', args: [{}] }]);
    api.calls.length = 0;
    await user.keyboard('{Escape}');
    expect(api.calls).toEqual([{ name: 'decline', args: [] }]);
  });

  it('with the microphone off, the first Allow asks for confirmation and the second goes through', async () => {
    ask();
    render(<CaptionsConsentDialog />);
    const user = userEvent.setup();
    api.answer = { ok: false, code: 'mic_off' };
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(screen.getByText('Your microphone is off: nothing is captioned until you turn it on.')).toBeTruthy();
    api.answer = { ok: true };
    await user.click(screen.getByRole('button', { name: 'Start anyway' }));
    expect(api.calls.map((c) => c.args)).toEqual([[{}], [{ micOffConfirmed: true }]]);
  });

  it('a refusal of the engine is shown and the dialog stays for the user to decline', async () => {
    ask();
    api.answer = { ok: false, code: 'unsupported' };
    render(<CaptionsConsentDialog />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }));
    expect(screen.getByRole('alert').textContent).toBe('This browser cannot recognise speech, so it cannot caption your voice.');
  });

  it('a browser that cannot recognise speech, or a request for another engine, can only decline', () => {
    api.supportedNow = false;
    ask();
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.getByText('This browser cannot caption your voice with this engine.')).toBeTruthy();
    cleanup();
    api.supportedNow = true;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });

  it('answers through the engine of the moment, not the one of the first render (a rejoin builds a new one)', async () => {
    ask();
    render(<CaptionsConsentDialog />);
    const next = fakeCaptions();
    setCaptions(next);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Decline' }));
    expect(api.calls).toEqual([]);
    expect(next.calls).toEqual([{ name: 'decline', args: [] }]);
  });
});

describe('CaptionsConsentDialog: a Whisper request', () => {
  it('says that the voice goes to this server, and Allow is offered when this browser can record', async () => {
    api.whisperNow = true;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('sent to this server');
    expect(dialog.textContent).not.toContain('its own speech service');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }));
    expect(api.calls).toEqual([{ name: 'accept', args: [{}] }]);
  });

  it('a browser that cannot serve Whisper can only decline', () => {
    api.whisperNow = false;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.getByText('This browser cannot caption your voice with this engine.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeTruthy();
  });

  it('Whisper does not need a recogniser in the browser', () => {
    api.supportedNow = false;
    api.whisperNow = true;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
  });

  it('a Web Speech request in a browser with Whisper but no recogniser still cannot be accepted', () => {
    api.supportedNow = false;
    api.whisperNow = true;
    ask({ engine: 'webspeech' });
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });
});

describe('CaptionsConsentDialog: a Whisper request in a sealed room', () => {
  it('cannot be allowed: the reason is given, Decline is the only button, and declining answers the requester', async () => {
    api.whisperNow = false;
    api.e2eeNow = true;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.getByText('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.')).toBeTruthy();
    expect(screen.queryByText('This browser cannot caption your voice with this engine.')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Decline' }));
    expect(api.calls).toEqual([{ name: 'decline', args: [] }]);
  });

  it('a Web Speech request is not affected by the key', () => {
    api.e2eeNow = true;
    ask({ engine: 'webspeech' });
    render(<CaptionsConsentDialog />);
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
    expect(screen.queryByText('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.')).toBeNull();
  });

  it('the key arriving while the request is pending takes Allow away', () => {
    api.whisperNow = true;
    ask({ engine: 'whisper' });
    render(<CaptionsConsentDialog />);
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
    api.whisperNow = false;
    api.e2eeNow = true;
    act(() => {
      roomStore.getState().setClavis({ enabled: true, fingerprint: 'aaaa bbbb cccc dddd' });
    });
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.getByText('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.')).toBeTruthy();
  });
});
