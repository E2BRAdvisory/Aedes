import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  nullMediaCommands,
  nullRoomCommands,
  services,
  setCaptions,
  setRecording,
  setWhiteboard,
  setVoiceActions,
  type RecordingApi,
  type VoiceCommandId,
  type WhiteboardApi,
} from '../../app/services';
import type { Features } from '../../core/signaling/protocol.gen';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { DEFAULT_SETTINGS, settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { fakeCaptions } from '../captions/testing';
import { shareVideoStore } from '../player/shareState';
import { PANEL_VOICE, VOLUME_STEP, createVoiceActions, useVoiceActions, voiceCommandOffered, type VoiceActionOptions } from './actions';

const PANELS = { settings: 'settings', network: 'network', recording: 'recording' };
let leave: ReturnType<typeof vi.fn>;
let options: VoiceActionOptions;
const features = (over: Partial<Record<keyof Features, unknown>> = {}): Features =>
  ({ whiteboard: true, editor: true, recording: true, player: true, captions: { webSpeech: true }, ...over }) as unknown as Features;
const room = (role: 'host' | 'guest' | 'presenter', over: Partial<Record<keyof Features, unknown>> = {}): void => {
  roomStore.setState({ role, selfPeerId: 'me', serverInfo: { features: features(over) } as never });
};
const run = (id: VoiceCommandId) => createVoiceActions(() => options).run(id);
const offered = (id: VoiceCommandId, buttons?: Record<string, boolean>) => voiceCommandOffered(id, buttons);

beforeEach(() => {
  leave = vi.fn();
  options = { panels: PANELS, leave: leave as unknown as () => void };
  roomStore.getState().resetRoom();
  collabStore.getState().reset();
  mediaStore.getState().reset();
  peersStore.getState().reset();
  uiStore.getState().resetRoom();
  settingsStore.getState().resetAll();
  shareVideoStore.getState().close();
  room('host');
  setCaptions(fakeCaptions());
});
afterEach(() => {
  setCaptions(null);
  setWhiteboard(null);
  setRecording(null);
  setVoiceActions(null);
  services.media = nullMediaCommands;
  services.room = nullRoomCommands;
  vi.restoreAllMocks();
});

describe('which commands are offered (flags, features, role)', () => {
  it('a command with no control of its own is always offered (the settings, the view, the voice)', () => {
    for (const id of ['themeDark', 'viewGrid', 'volumeUp', 'commandsHelp', 'recognizeIt', 'barTop'] as const) expect(offered(id, { more: false, mic: false })).toBe(true);
  });

  it('a hidden dock button hides its commands, and only its own', () => {
    expect(offered('micOff')).toBe(true);
    expect(offered('micOff', { mic: false })).toBe(false);
    expect(offered('camOn', { cam: false })).toBe(false);
    expect(offered('camOff', { cam: false })).toBe(false);
    expect(offered('camOn', { mic: false })).toBe(true);
    expect(offered('handRaise', { hand: false })).toBe(false);
    expect(offered('handLower', { hand: false })).toBe(false);
    expect(offered('swapCamera', { swapCamera: false })).toBe(false);
    expect(offered('leave', { leave: false })).toBe(false);
    expect(offered('leave', {})).toBe(true);
  });

  it('a More entry the dock hides, or the whole More menu hidden, hides the commands that open it', () => {
    expect(offered('chatOpen')).toBe(true);
    expect(offered('chatOpen', { chat: false })).toBe(false);
    expect(offered('filesOpen', { chat: false })).toBe(false);
    expect(offered('participantsOpen', { chat: false })).toBe(false);
    expect(offered('settingsOpen', { settings: false })).toBe(false);
    expect(offered('networkClose', { network: false })).toBe(false);
    expect(offered('recordingOpen', { recording: false })).toBe(false);
    expect(offered('editorOpen', { editor: false })).toBe(false);
    expect(offered('shareVideo', { player: false })).toBe(false);
    expect(offered('captionsStart', { captions: false })).toBe(false);
    for (const id of ['chatOpen', 'settingsOpen', 'networkOpen', 'recordingOpen', 'editorOpen', 'shareVideo', 'captionsStart'] as const) expect(offered(id, { more: false }), id).toBe(false);
    expect(offered('micOff', { more: false })).toBe(true); // a dock button, not a More entry
  });

  it('a server feature that is off, or still unknown, hides its commands (like the More menu does)', () => {
    room('host', { whiteboard: false, editor: false, recording: false, player: false });
    for (const id of ['whiteboardOpen', 'editorOpen', 'recordingOpen', 'recordStop', 'recordPause', 'recordResume', 'shareVideo'] as const) expect(offered(id), id).toBe(false);
    roomStore.setState({ serverInfo: null });
    expect(offered('recordingOpen')).toBe(false);
    expect(offered('whiteboardClose')).toBe(false);
  });

  it('the whiteboard is for host and presenter; a guest hears "not available"', () => {
    room('guest');
    expect(offered('whiteboardOpen')).toBe(false);
    expect(offered('whiteboardClose')).toBe(false);
    room('presenter');
    expect(offered('whiteboardOpen')).toBe(true);
    room('host');
    expect(offered('whiteboardOpen')).toBe(true);
  });

  it('captions: off when the server switched Web Speech off or this browser cannot recognise; a welcome without the block means "not off"', () => {
    expect(offered('captionsStart')).toBe(true);
    room('host', { captions: { webSpeech: false } });
    expect(offered('captionsStop')).toBe(false);
    room('host', { captions: undefined });
    expect(offered('captionsStart')).toBe(true);
    setCaptions(fakeCaptions({ supported: false }));
    expect(offered('captionsStart')).toBe(false);
  });
});

describe('what the commands do', () => {
  it('the microphone, the camera and the hand go through the same facades as the dock', async () => {
    const media = { ...nullMediaCommands, setMicEnabled: vi.fn(() => Promise.resolve()), startCam: vi.fn(() => Promise.resolve()), stopCam: vi.fn(() => Promise.resolve()), swapCamera: vi.fn(() => Promise.resolve()) };
    const roomCommands = { ...nullRoomCommands, raiseHand: vi.fn(() => Promise.resolve()) };
    services.media = media;
    services.room = roomCommands;
    await run('micOff');
    expect(media.setMicEnabled).toHaveBeenCalledWith(false);
    await run('camOn');
    expect(media.startCam).toHaveBeenCalledTimes(1);
    mediaStore.getState().setLocalTrack('cam', {} as MediaStream, true);
    await run('camOn'); // already on: nothing to do
    expect(media.startCam).toHaveBeenCalledTimes(1);
    await run('camOff');
    expect(media.stopCam).toHaveBeenCalledTimes(1);
    await run('handRaise');
    expect(roomCommands.raiseHand).toHaveBeenLastCalledWith(true);
    peersStore.getState().setPeers(peerInfo('me', { media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: true, rec: false, privacy: false } }), []);
    await run('handRaise'); // already up
    expect(roomCommands.raiseHand).toHaveBeenCalledTimes(1);
    await run('handLower');
    expect(roomCommands.raiseHand).toHaveBeenLastCalledWith(false);
  });

  it('swapping needs a second camera and a running one: otherwise it fails (the banner says so)', () => {
    const swap = vi.fn(() => Promise.resolve());
    services.media = { ...nullMediaCommands, swapCamera: swap };
    expect(() => run('swapCamera')).toThrow();
    mediaStore.getState().setDevices({ audioinput: [], audiooutput: [], videoinput: [{ deviceId: 'a', label: 'A' }, { deviceId: 'b', label: 'B' }] } as never);
    mediaStore.getState().setLocalTrack('cam', {} as MediaStream, true);
    void run('swapCamera');
    expect(swap).toHaveBeenCalledTimes(1);
  });

  it('leave calls the page\'s own leave, and nothing else does', () => {
    void run('leave');
    expect(leave).toHaveBeenCalledTimes(1);
    void run('micOff');
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('the Tabularium opens on the tab asked for and closes', () => {
    void run('filesOpen');
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'files' });
    void run('participantsOpen');
    expect(uiStore.getState().tabularium.tab).toBe('participants');
    void run('chatOpen');
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'chat' });
    void run('chatClose');
    expect(uiStore.getState().tabularium.open).toBe(false);
  });

  it('the panels use the names the room page gave', () => {
    options = { ...options, panels: { settings: 's!', network: 'n!', recording: 'r!' } };
    void run('settingsOpen');
    void run('networkOpen');
    void run('recordingOpen');
    expect(uiStore.getState().panels).toEqual(['s!', 'n!', 'r!']);
    void run('settingsClose');
    void run('networkClose');
    expect(uiStore.getState().panels).toEqual(['r!']);
    void run('commandsHelp');
    expect(uiStore.getState().panels).toContain(PANEL_VOICE);
  });

  it('recording: stop, pause and resume act on the running recording and fail when there is none', async () => {
    let state: 'idle' | 'recording' | 'paused' = 'idle';
    const api = {
      getSnapshot: () => ({ state, source: null, mode: null, mime: null }),
      pause: vi.fn(() => state === 'recording'),
      resume: vi.fn(() => state === 'paused'),
      stop: vi.fn(() => Promise.resolve(null)),
    } as unknown as RecordingApi;
    setRecording(api);
    await expect(Promise.resolve().then(() => run('recordStop'))).rejects.toThrow();
    expect(() => run('recordPause')).toThrow();
    state = 'recording';
    expect(() => run('recordPause')).not.toThrow();
    state = 'paused';
    expect(() => run('recordResume')).not.toThrow();
    await run('recordStop');
    expect(api.stop).toHaveBeenCalledTimes(1);
  });

  it('the whiteboard opens and closes for everyone; a refusal fails the command; already in that state does nothing', async () => {
    const action = vi.fn((): Promise<unknown> => Promise.resolve({ ok: true, version: 1 }));
    setWhiteboard({ action } as unknown as WhiteboardApi);
    await run('whiteboardOpen');
    expect(action).toHaveBeenLastCalledWith({ action: 'open' });
    collabStore.getState().applyWbAction({ open: true });
    await run('whiteboardOpen');
    expect(action).toHaveBeenCalledTimes(1);
    await run('whiteboardClose');
    expect(action).toHaveBeenLastCalledWith({ action: 'close' });
    action.mockResolvedValueOnce({ ok: false, code: 'auth.forbidden' });
    await expect(run('whiteboardClose') as Promise<void>).rejects.toThrow('auth.forbidden');
  });

  it('the editor opens and closes for this user', () => {
    void run('editorOpen');
    expect(collabStore.getState().editor.open).toBe(true);
    void run('editorClose');
    expect(collabStore.getState().editor.open).toBe(false);
  });

  it('the share dialog opens', () => {
    void run('shareVideo');
    expect(shareVideoStore.getState().request).not.toBeNull();
  });

  it('"start captions" opens the start dialog, where the user reads that the text is shared with the room; it never starts them by itself', () => {
    const captions = fakeCaptions();
    setCaptions(captions);
    void run('captionsStart');
    expect(collabStore.getState().captions.startOpen).toBe(true);
    expect(captions.calls).toEqual([]);
  });

  it('"start captions" with the captions already on does nothing; "stop captions" stops the local ones', () => {
    const captions = fakeCaptions();
    setCaptions(captions);
    collabStore.getState().setCaptionsState({ capture: 'listening' });
    void run('captionsStart');
    expect(collabStore.getState().captions.startOpen).toBe(false);
    void run('captionsStop');
    expect(captions.calls).toEqual([{ name: 'stopLocal', args: [] }]);
  });

  // [command, setting, value before, value after]: from the other value first, so that the command is what changes it
  it.each([
    ['themeDark', 'theme', 'light', 'dark'],
    ['themeLight', 'theme', 'dark', 'light'],
    ['viewAuto', 'participantView', 'grid', 'auto'],
    ['viewGrid', 'participantView', 'auto', 'grid'],
    ['viewSpeaker', 'participantView', 'auto', 'speaker'],
    ['viewSidebar', 'participantView', 'auto', 'sidebar'],
    ['mirrorOff', 'mirrorSelfVideo', true, false],
    ['mirrorOn', 'mirrorSelfVideo', false, true],
    ['fitContain', 'videoObjectFit', 'fill', 'contain'],
    ['fitCover', 'videoObjectFit', 'fill', 'cover'],
    ['ratio43', 'aspectRatio', '9:16', '4:3'],
    ['ratio11', 'aspectRatio', '9:16', '1:1'],
    ['ratio169', 'aspectRatio', '9:16', '16:9'],
    ['barTop', 'barPosition', 'bottom', 'top'],
    ['barBottom', 'barPosition', 'top', 'bottom'],
    ['soundsOff', 'sounds', true, false],
    ['soundsOn', 'sounds', false, true],
    ['announcementsOff', 'announcements', true, false],
    ['announcementsOn', 'announcements', false, true],
    ['shortcutsOff', 'shortcuts', true, false],
    ['shortcutsOn', 'shortcuts', false, true],
    ['buttonsKeepVisible', 'keepButtonsVisible', false, true],
    ['buttonsAutoHide', 'keepButtonsVisible', true, false],
  ] as const)('%s sets the setting %s from %s to %s', (id, key, before, after) => {
    expect(settingsStore.getState().set(key, before as never)).toBe(true);
    void run(id);
    expect(settingsStore.getState()[key]).toBe(after);
  });

  it('the volume moves by a step and stays between 0 and 1', () => {
    settingsStore.getState().set('outputVolume', 0.5);
    void run('volumeUp');
    expect(settingsStore.getState().outputVolume).toBeCloseTo(0.5 + VOLUME_STEP, 5);
    settingsStore.getState().set('outputVolume', 0.95);
    void run('volumeUp');
    expect(settingsStore.getState().outputVolume).toBe(1);
    settingsStore.getState().set('outputVolume', 0.05);
    void run('volumeDown');
    expect(settingsStore.getState().outputVolume).toBe(0);
    expect(DEFAULT_SETTINGS.outputVolume).toBe(1);
  });

  it('the voice\'s own commands are not room actions', () => {
    expect(() => run('recognizeIt')).toThrow();
    expect(() => run('leaveConfirm')).toThrow();
  });
});

describe('useVoiceActions', () => {
  it('registers the actions while mounted and removes them on unmount', () => {
    const prev = setVoiceActions(null);
    expect(prev).toBeNull();
    const { unmount } = renderHook(() => {
      useVoiceActions(options);
    });
    const mounted = setVoiceActions(null);
    expect(mounted).not.toBeNull();
    setVoiceActions(mounted);
    unmount();
    expect(setVoiceActions(null)).toBeNull();
  });

  it('the actions read the latest options (the flags of the latest render)', () => {
    const { rerender } = renderHook((o: VoiceActionOptions) => {
      useVoiceActions(o);
    }, { initialProps: options });
    const actions = setVoiceActions(null);
    setVoiceActions(actions);
    expect(actions?.available('micOff')).toBe(true);
    rerender({ ...options, buttons: { mic: false } });
    expect(actions?.available('micOff')).toBe(false);
  });

  it('leaves a newer registration alone when an older mount goes away', () => {
    const first = renderHook(() => {
      useVoiceActions(options);
    });
    const second = renderHook(() => {
      useVoiceActions(options);
    });
    const newer = setVoiceActions(null);
    setVoiceActions(newer);
    first.unmount();
    expect(setVoiceActions(null)).toBe(newer);
    setVoiceActions(newer);
    second.unmount();
    expect(setVoiceActions(null)).toBeNull();
  });
});
