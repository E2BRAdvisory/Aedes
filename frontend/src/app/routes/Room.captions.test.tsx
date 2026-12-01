// P5-T13: the live captions mounted in the room page over the real runtime (caption box, More menu entry, start and consent dialogs, engine lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER } from '../../core/signaling/testing/MockSignalingBus';
import { FakeRecognizer, FakeRecognizerCtor } from '../../core/speech/testing';
import { setSpeechEngine } from '../../core/speech/SpeechEngine';
import { resetI18n } from '../../i18n';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { srv } from '../../store/testing';
import { bootRig, ROOM, settle, type Rig } from '../roomTesting';
import { clavisService, getCaptions, installRoomRuntime, uninstallRoomRuntime } from '../services';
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

const speak = (bus: Rig['runtime']['bus'], text: string, at: number, final = true): void => {
  act(() => {
    bus.emit('dc.speech', { peerId: OTHER_PEER, speech: { text, final, at } });
  });
};

describe('Room: live captions', () => {
  it('the caption box sits in the Spatium and follows the store: nothing while idle, the transcript once someone speaks', async () => {
    const r = await mountRoom();
    expect(document.querySelector('.ae-captions')).toBeNull();
    speak(r.runtime.bus, 'good morning', 1);
    const box = document.querySelector('.ae-captions');
    expect(box).not.toBeNull();
    expect(box?.closest('.ae-room__spatium')).not.toBeNull();
    expect(within(box as HTMLElement).getByRole('log').textContent).toContain('good morning');
    expect(within(box as HTMLElement).getByRole('log').textContent).toContain('Bo');
  });

  it('the More menu has a "Live captions" entry that opens the start dialog, and the dialog starts the local captions on the real engine', async () => {
    await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(screen.getByTestId('dock-more'));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Live captions' }));
    const dialog = screen.getByRole('dialog', { name: 'Live captions' });
    expect(getCaptions().active).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Start captions' }));
    const micOff = screen.queryByRole('alertdialog', { name: 'Your microphone is off' }); // the rig's microphone may not be on the air
    if (micOff !== null) await user.click(within(micOff).getByRole('button', { name: 'Start anyway' }));
    expect(['listening', 'paused']).toContain(collabStore.getState().captions.capture); // paused when the microphone is not on the air
    expect(screen.queryByRole('dialog', { name: 'Live captions' })).toBeNull();
    expect(document.querySelector('.ae-captions')).not.toBeNull();
  });

  it('a request from a presenter shows the consent dialog; Decline answers the requester and captures nothing', async () => {
    const r = await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    act(() => {
      r.runtime.bus.emit('caption.request_start', srv('caption.request_start', { language: 'it-IT', engine: 'webspeech' }, { senderId: OTHER_PEER }));
    });
    const dialog = screen.getByRole('alertdialog', { name: 'Turn on live captions?' });
    expect(FakeRecognizer.instances).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }));
    expect(r.frames('caption.consent')).toMatchObject([{ payload: { accepted: false } }]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(collabStore.getState().captions.capture).toBe('off');
  });

  it('the engine is gone with the room: the recogniser is released, no listener is left on the bus, the facade is inert again', async () => {
    const r = await mountRoom();
    const api = getCaptions();
    expect(api.active).toBe(true);
    act(() => {
      api.startLocal('it-IT', { micOffConfirmed: true });
    });
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(getCaptions()).not.toBe(api);
    expect(getCaptions().active).toBe(false);
    for (const rec of FakeRecognizer.instances) expect(rec.running).toBe(false);
    expect(collabStore.getState().captions).toMatchObject({ capture: 'off', lines: [] });
  });
});
