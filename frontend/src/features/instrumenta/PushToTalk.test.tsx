import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { nullMediaCommands, nullRoomCommands, services, setPushToTalkCommands, type MediaCommands, type RoomCommands } from '../../app/services';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { announcer } from '../../ui/announcer';
import { MicButton } from './MicButton';
import { PushToTalk } from './PushToTalk';

const press = vi.fn();
const setEnabled = vi.fn();
let setMic: Mock<() => Promise<void>>;
let hand: Mock<() => Promise<void>>;

const stream = (): MediaStream => ({ id: 's', getTracks: () => [] }) as unknown as MediaStream;
const keyDown = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { key, ...init });
const keyUp = (key: string) => fireEvent.keyUp(document.body, { key });
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  press.mockReset();
  setEnabled.mockReset();
  setPushToTalkCommands({ press, setEnabled });
  setMic = vi.fn<() => Promise<void>>(() => Promise.resolve());
  hand = vi.fn<() => Promise<void>>(() => Promise.resolve());
  services.media = { ...nullMediaCommands, setMicEnabled: setMic, support: () => ({ screen: true, speaker: false }) } satisfies MediaCommands;
  services.room = { ...nullRoomCommands, raiseHand: hand } satisfies RoomCommands;
  mediaStore.getState().reset();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me'), []);
  uiStore.getState().resetRoom();
  settingsStore.getState().resetAll();
  announcer.clear();
});
afterEach(() => {
  cleanup();
  setPushToTalkCommands(null);
  services.media = nullMediaCommands;
  services.room = nullRoomCommands;
  vi.useRealTimers();
});

const mount = async (extra?: Record<string, () => void>) => {
  const view = render(
    <PushToTalk {...(extra ? { extra } : {})}>
      <MicButton />
    </PushToTalk>,
  );
  await flush();
  return view;
};

describe('letter shortcuts', () => {
  it('"a" toggles the microphone like the button and announces the result politely', async () => {
    await mount();
    act(() => { mediaStore.getState().setLocalTrack('mic', stream(), true); });
    keyDown('a');
    await flush();
    expect(setMic).toHaveBeenCalledWith(false);
    expect(announcer.getSnapshot().polite.message).toBe('Microphone off');
  });

  it('shares the in-flight guard with the button: a key during a running toggle is ignored', async () => {
    let finish!: () => void;
    setMic.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    await mount();
    fireEvent.click(screen.getByTestId('dock-mic'));
    keyDown('a');
    keyDown('a');
    expect(setMic).toHaveBeenCalledTimes(1);
    finish();
    await flush();
    keyDown('a');
    expect(setMic).toHaveBeenCalledTimes(2);
  });

  it('is off when the setting is off or the action is switched off', async () => {
    await mount();
    act(() => { settingsStore.getState().set('shortcuts', false); });
    keyDown('a');
    expect(setMic).not.toHaveBeenCalled();
    act(() => { settingsStore.getState().set('shortcuts', true); settingsStore.getState().set('disabledShortcuts', ['mic']); });
    keyDown('a');
    expect(setMic).not.toHaveBeenCalled();
    keyDown('h');
    await flush();
    expect(hand).toHaveBeenCalledWith(true);
  });

  it('a hidden control has no shortcut, an unavailable extra action is a no-op, an extra one runs', async () => {
    const open = vi.fn();
    render(
      <PushToTalk buttons={{ mic: false }} extra={{ settings: open }}>
        <span />
      </PushToTalk>,
    );
    await flush();
    keyDown('a');
    expect(setMic).not.toHaveBeenCalled();
    expect(keyDown('r')).toBe(true); // no handler: not prevented
    keyDown('o');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('"c" opens and closes the chat drawer', async () => {
    await mount();
    keyDown('c');
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'chat' });
    keyDown('c');
    expect(uiStore.getState().tabularium.open).toBe(false);
  });

  it('is silent while typing in a field', async () => {
    render(
      <PushToTalk>
        <input data-testid="f" />
      </PushToTalk>,
    );
    await flush();
    fireEvent.keyDown(screen.getByTestId('f'), { key: 'a' });
    expect(setMic).not.toHaveBeenCalled();
  });
});

describe('push-to-talk', () => {
  const enable = async () => {
    await mount();
    act(() => { settingsStore.getState().set('pushToTalk', true); });
    await flush();
  };

  it('mirrors the setting into the engine', async () => {
    await mount();
    expect(setEnabled).toHaveBeenLastCalledWith(false);
    act(() => { settingsStore.getState().set('pushToTalk', true); });
    expect(setEnabled).toHaveBeenLastCalledWith(true);
  });

  it('space opens the microphone while held and closes it on release', async () => {
    await enable();
    keyDown(' ');
    expect(press).toHaveBeenLastCalledWith(true);
    keyDown(' ', { repeat: true });
    keyUp(' ');
    expect(press.mock.calls).toEqual([[true], [false]]);
  });

  it('space does nothing when push-to-talk is off', async () => {
    await mount();
    keyDown(' ');
    expect(press).not.toHaveBeenCalled();
  });

  it('space on the focused mic button clicks it instead of talking', async () => {
    await enable();
    fireEvent.keyDown(screen.getByTestId('dock-mic'), { key: ' ' });
    expect(press).not.toHaveBeenCalled();
  });

  it('long press on the mic button talks and the click that follows does not toggle', async () => {
    await enable();
    const button = screen.getByTestId('dock-mic');
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(400); });
    expect(press).toHaveBeenLastCalledWith(true);
    fireEvent.pointerUp(button, { pointerId: 1 });
    expect(press).toHaveBeenLastCalledWith(false);
    fireEvent.click(button);
    expect(setMic).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(setMic).toHaveBeenCalledTimes(1);
  });

  it('a short press is a normal toggle', async () => {
    await enable();
    const button = screen.getByTestId('dock-mic');
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button);
    expect(press).not.toHaveBeenCalled();
    expect(setMic).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['window blur', () => window.dispatchEvent(new Event('blur'))],
    ['pointercancel', () => fireEvent.pointerCancel(document.body, { pointerId: 1 })],
  ])('releases on %s', async (_n, release) => {
    await enable();
    const button = screen.getByTestId('dock-mic');
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(400); });
    release();
    expect(press).toHaveBeenLastCalledWith(false);
  });

  it('releases when the page is hidden', async () => {
    await enable();
    keyDown(' ');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(press).toHaveBeenLastCalledWith(false);
  });

  it('releases on unmount (no microphone left open) and removes its listeners', async () => {
    const view = await mount();
    act(() => { settingsStore.getState().set('pushToTalk', true); });
    keyDown(' ');
    view.unmount();
    expect(press).toHaveBeenLastCalledWith(false);
    press.mockClear();
    keyDown(' ');
    expect(press).not.toHaveBeenCalled();
  });

  it('releases when the push-to-talk setting is switched off while held', async () => {
    await enable();
    keyDown(' ');
    act(() => { settingsStore.getState().set('pushToTalk', false); });
    expect(press).toHaveBeenLastCalledWith(false);
  });

  it('shows the held state on the button', async () => {
    await enable();
    act(() => { mediaStore.getState().setPtt({ pressed: true }); });
    expect(screen.getByTestId('dock-mic').getAttribute('data-ptt')).toBe('held');
  });
});

describe('mic toggle under push-to-talk acts on what the user wants, not on what is on the air', () => {
  const stage = (wanted: boolean) => {
    act(() => {
      settingsStore.getState().set('pushToTalk', true);
      mediaStore.getState().setPtt({ enabled: true, pressed: false });
      mediaStore.getState().setLocalTrack('mic', stream(), false, wanted); // gate closed: nothing on the air
    });
  };

  it('"a" mutes (wanted false, announced as muted), then makes it ready again', async () => {
    await mount();
    stage(true);
    keyDown('a');
    await flush();
    expect(setMic).toHaveBeenLastCalledWith(false);
    expect(announcer.getSnapshot().polite.message).toBe('Microphone muted');
    act(() => { mediaStore.getState().setLocalTrack('mic', stream(), false, false); }); // engine confirms: wanted false
    keyDown(' '); // muted: space opens nothing on the engine side (gate cannot open a muted mic)
    keyUp(' ');
    keyDown('a');
    await flush();
    expect(setMic).toHaveBeenLastCalledWith(true);
    expect(announcer.getSnapshot().polite.message).toBe('Push-to-talk: hold space to talk');
  });

  it('the button reflects ready / live / muted and its click toggles wanted', async () => {
    await mount();
    stage(true);
    const button = screen.getByTestId('dock-mic');
    expect(button.getAttribute('aria-label')).toBe('Mute microphone');
    expect(button.getAttribute('data-ptt')).toBe('ready');
    expect(button.getAttribute('aria-description')).toBe('Push-to-talk ready: hold space to talk');
    act(() => { mediaStore.getState().setPtt({ pressed: true }); });
    expect(button.getAttribute('data-ptt')).toBe('held');
    act(() => { mediaStore.getState().setPtt({ pressed: false }); });
    fireEvent.click(button);
    expect(setMic).toHaveBeenLastCalledWith(false);
    await flush();
    act(() => { mediaStore.getState().setLocalTrack('mic', stream(), false, false); });
    expect(button.getAttribute('aria-label')).toBe('Unmute microphone');
    expect(button.getAttribute('data-ptt')).toBeNull();
  });

  it('without push-to-talk nothing changes: on/off announcements', async () => {
    await mount();
    act(() => { mediaStore.getState().setLocalTrack('mic', stream(), false); });
    keyDown('a');
    await flush();
    expect(setMic).toHaveBeenLastCalledWith(true);
    expect(announcer.getSnapshot().polite.message).toBe('Microphone on');
  });
});

describe('leave shortcut always asks', () => {
  it('x opens a confirmation; the exit runs only after confirming', async () => {
    const exit = vi.fn();
    render(<PushToTalk extra={{ leave: exit }}><span /></PushToTalk>);
    await flush();
    keyDown('x');
    await flush();
    expect(exit).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(exit).not.toHaveBeenCalled();
    keyDown('x');
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await flush();
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('a repeated x while asking does not leave', async () => {
    const exit = vi.fn();
    render(<PushToTalk extra={{ leave: exit }}><span /></PushToTalk>);
    await flush();
    keyDown('x');
    await flush();
    keyDown('x');
    await flush();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('unmount policy', () => {
  it('keeps the engine gate on the persisted setting, closes a held key, and re-applies the setting on remount', async () => {
    const first = await mount();
    act(() => { settingsStore.getState().set('pushToTalk', true); });
    keyDown(' ');
    setEnabled.mockClear();
    first.unmount();
    expect(press).toHaveBeenLastCalledWith(false);
    expect(setEnabled).not.toHaveBeenCalledWith(false);
    setEnabled.mockClear();
    settingsStore.getState().set('pushToTalk', false); // changed while unmounted
    await mount();
    expect(setEnabled).toHaveBeenCalledWith(false);
  });
});
