// P5-T14: the voice commands mounted in the room page over the real runtime (More menu entry, panel, banner, actions, leave question, engine lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeRecognizer, FakeRecognizerCtor } from '../../core/speech/testing';
import { setSpeechEngine } from '../../core/speech/SpeechEngine';
import { resetI18n } from '../../i18n';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { uiStore } from '../../store/uiStore';
import { bootRig, ROOM, settle, type Rig } from '../roomTesting';
import { clavisService, getVoice, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let rig: Rig;
let stubs: { restore: () => void };

async function mountRoom(): Promise<Rig> {
  const r = bootRig();
  await r.runtime.dispose();
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const micOnAir = (on: boolean): void => {
  act(() => {
    mediaStore.getState().setLocalTrack('mic', on ? ({} as MediaStream) : null, on);
  });
};
const rec = (): FakeRecognizer => {
  const r = FakeRecognizer.instances[0];
  if (r === undefined) throw new Error('no recogniser');
  return r;
};
const say = (text: string): void => {
  act(() => {
    rec().result([[text, true]]);
  });
};
const user = () => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });

/** Opens the panel from the More menu and flips the switch on: what a user does. */
async function turnOn(): Promise<void> {
  const u = user();
  await u.click(screen.getByTestId('dock-more'));
  await u.click(screen.getByRole('menuitemcheckbox', { name: 'Voice commands' }));
  await u.click(screen.getByRole('switch', { name: 'Listen for voice commands' }));
  await u.keyboard('{Escape}'); // close the panel: the commands keep listening
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.stubGlobal('SpeechRecognition', FakeRecognizerCtor);
  FakeRecognizer.reset();
  setSpeechEngine(null);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  setSpeechEngine(null);
  vi.unstubAllGlobals();
  resetI18n();
  vi.useRealTimers();
});

describe('Room: voice commands', () => {
  it('the More menu has a "Voice commands" entry that opens the panel; nothing listens until the switch is on', async () => {
    await mountRoom();
    micOnAir(true);
    const u = user();
    await u.click(screen.getByTestId('dock-more'));
    await u.click(screen.getByRole('menuitemcheckbox', { name: 'Voice commands' }));
    const dialog = screen.getByRole('dialog', { name: 'Voice commands' });
    expect(within(dialog).getByRole('switch', { name: 'Listen for voice commands' }).getAttribute('aria-checked')).toBe('false');
    expect(FakeRecognizer.instances).toHaveLength(0);
    await u.click(within(dialog).getByRole('switch', { name: 'Listen for voice commands' }));
    expect(collabStore.getState().voice).toMatchObject({ enabled: true, status: 'listening' });
    expect(rec().running).toBe(true);
  });

  it('with the microphone off the air it waits; a muted user is not listened to', async () => {
    await mountRoom();
    micOnAir(false);
    await turnOn();
    expect(collabStore.getState().voice.status).toBe('needs-mic');
    expect(FakeRecognizer.instances.every((r) => !r.running)).toBe(true);
    micOnAir(true);
    expect(collabStore.getState().voice.status).toBe('listening');
    expect(rec().running).toBe(true);
  });

  it('a spoken command acts like the dock: "open network" opens the panel, and the banner says what was heard', async () => {
    await mountRoom();
    micOnAir(true);
    await turnOn();
    say('open network');
    expect(uiStore.getState().panels).toContain('network');
    expect(screen.getByTestId('voice-say').textContent).toBe('You say: “open network”');
    act(() => {
      vi.advanceTimersByTime(2_800);
    });
    expect(screen.getByTestId('voice-say').textContent).toBe('');
  });

  it('"help" opens the command list', async () => {
    await mountRoom();
    micOnAir(true);
    await turnOn();
    say('what can I say');
    expect(screen.getByRole('dialog', { name: 'Voice commands' })).toBeTruthy();
    expect(screen.getByText('open chat')).toBeTruthy();
  });

  it('"recognize Italian" switches the language of the commands and of the recogniser', async () => {
    await mountRoom();
    micOnAir(true);
    await turnOn();
    say('recognize Italian');
    expect(collabStore.getState().voice.lang).toBe('it');
    expect(rec().langs.at(-1)).toBe('it-IT');
    say('apri le impostazioni');
    expect(uiStore.getState().panels).toContain('settings');
  });

  it('a command the server turned off is heard but not done: the whiteboard is for a presenter, and this guest is not one', async () => {
    await mountRoom();
    micOnAir(true);
    await turnOn();
    say('open whiteboard');
    expect(collabStore.getState().whiteboard.open).toBe(false);
    expect(screen.getByTestId('voice-say').textContent).toContain('Not available here');
  });

  it('leaving by voice asks first and leaves only on "yes"', async () => {
    const r = await mountRoom();
    micOnAir(true);
    await turnOn();
    say('leave the room');
    expect(screen.getByRole('alertdialog', { name: 'Leave the room?' })).toBeTruthy();
    expect(r.frames('room.leave')).toHaveLength(0);
    say('no');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(r.frames('room.leave')).toHaveLength(0);
    say('leave the room');
    say('yes');
    await act(async () => {
      await settle(50);
    });
    expect(r.frames('room.leave')).toHaveLength(1);
  });

  it('"yes" with no question open does nothing', async () => {
    const r = await mountRoom();
    micOnAir(true);
    await turnOn();
    say('yes');
    say('confirm');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(r.frames('room.leave')).toHaveLength(0);
  });

  it('the engine is gone with the room: the recogniser is released, no listener is left on the bus, the facade is inert and the state is off', async () => {
    const r = await mountRoom();
    micOnAir(true);
    await turnOn();
    const api = getVoice();
    expect(api.active).toBe(true);
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(getVoice()).not.toBe(api);
    expect(getVoice().active).toBe(false);
    for (const x of FakeRecognizer.instances) expect(x.running).toBe(false);
    expect(collabStore.getState().voice).toMatchObject({ enabled: false, status: 'off', banner: null, leavePending: false });
    // the microphone coming back later wakes nothing
    micOnAir(true);
    expect(FakeRecognizer.instances.every((x) => !x.running)).toBe(true);
  });
});
