// P5-T22: what the settings tabs need from the room runtime: video quality, the level of the microphone, the room-wide
// noise suppression and lobby requests, the rename with a picture, and the saved noise choice at join.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootRig, settle, type Rig } from './roomTesting';
import {
  clavisService,
  coreVideoFps,
  coreVideoQuality,
  getMicLevel,
  lobby,
  publishMicLevel,
  services,
  setSettingsCommands,
  settingsServices,
  subscribeMicLevel,
} from './services';
import { OTHER_PEER } from '../core/signaling/testing/MockSignalingBus';
import { resetRoomScopedStores } from '../store/bindings';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { DEFAULT_SETTINGS, settingsStore } from '../store/settingsStore';

let rig: Rig | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  settingsStore.setState({ ...DEFAULT_SETTINGS });
  publishMicLevel(0);
});
afterEach(async () => {
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  setSettingsCommands(null);
  vi.useRealTimers();
});

describe('settings value mapping', () => {
  it('maps the settings quality names to the capture engine ones', () => {
    expect(coreVideoQuality('uhd')).toBe('4k');
    expect(coreVideoQuality('hd')).toBe('hd');
    expect(coreVideoQuality('qvga')).toBe('qvga');
  });

  it.each([
    [60, 60],
    [30, 30],
    [24, 30],
    [20, 15],
    [10, 15],
    [7, 5],
    [1, 5],
    [45, 60],
  ])('rounds %i fps to the engine step %i', (stored, step) => {
    expect(coreVideoFps(stored)).toBe(step);
  });
});

describe('microphone level', () => {
  it('notifies only on a change, clamps to 0..1, ignores non-finite values and stops after unsubscribe', () => {
    const seen: number[] = [];
    const off = subscribeMicLevel(() => seen.push(getMicLevel()));
    publishMicLevel(0.4);
    publishMicLevel(0.4);
    publishMicLevel(7);
    publishMicLevel(-3);
    publishMicLevel(Number.NaN);
    expect(seen).toEqual([0.4, 1, 0]);
    off();
    publishMicLevel(0.5);
    expect(seen).toEqual([0.4, 1, 0]);
  });

  it('the capture engine of a visit feeds it while the microphone is on the air', async () => {
    const r = (rig = bootRig());
    await r.runtime.prejoinMedia.startMic();
    await settle(400);
    expect(getMicLevel()).toBeGreaterThan(0);
  });
});

describe('inert settings commands', () => {
  it('answer "not available" outside a visit and never throw', async () => {
    await expect(settingsServices.setNoiseSuppressionForAll(true)).resolves.toEqual({ ok: false, code: 'client.disconnected' });
    expect(settingsServices).not.toHaveProperty('setLobby'); // lobby.set belongs to the lobby facade (P5-T12)
    await expect(settingsServices.setVideoQuality('hd', 30)).resolves.toBeUndefined();
  });
});

describe('settings commands over the wire', () => {
  it('room-wide noise suppression and the lobby go out as presenter requests and come back as outcomes', async () => {
    const r = (rig = bootRig());
    await r.join();
    await settle();
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'moderation.noise_suppression') r.mock.ack(socket, frame.id, true, { affected: [OTHER_PEER] });
      else if (frame.type === 'lobby.set') r.mock.ack(socket, frame.id, false, undefined, 'auth.forbidden');
      else return base?.(socket, frame) ?? false;
      return true;
    };
    const run = async <T>(p: Promise<T>): Promise<T> => {
      await settle(10);
      return p;
    };
    await expect(run(settingsServices.setNoiseSuppressionForAll(true))).resolves.toEqual({ ok: true });
    const ns = r.frames('moderation.noise_suppression');
    expect(ns).toHaveLength(1);
    expect(ns[0]?.payload).toEqual({ enabled: true });
    expect(ns[0]).not.toHaveProperty('targetPeerId'); // everyone, not one peer
    await expect(run(lobby.setEnabled(true))).resolves.toEqual({ ok: false, code: 'auth.forbidden' }); // the Room tab's path (P5-T12 facade)
    expect(r.frames('lobby.set')[0]?.payload).toEqual({ enabled: true });
    // after the exit the facade is inert again
    r.runtime.session.leave();
    await r.runtime.whenExited();
    await expect(lobby.setEnabled(false)).resolves.toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('rename sends the picture only when there is one, and an empty string clears it', async () => {
    const r = (rig = bootRig());
    await r.join();
    await settle();
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'peer.rename') r.mock.ack(socket, frame.id, true);
      else return base?.(socket, frame) ?? false;
      return true;
    };
    const run = async <T>(p: Promise<T>): Promise<T> => {
      await settle(10);
      return p;
    };
    await expect(run(services.room.rename?.('Eve') ?? Promise.resolve({ ok: false }))).resolves.toEqual({ ok: true });
    await expect(run(services.room.rename?.('Eve', 'https://img.example/a.png') ?? Promise.resolve({ ok: false }))).resolves.toEqual({ ok: true });
    await expect(run(services.room.rename?.('Eve', '') ?? Promise.resolve({ ok: false }))).resolves.toEqual({ ok: true });
    expect(r.frames('peer.rename').map((f) => f.payload)).toEqual([
      { displayName: 'Eve' },
      { displayName: 'Eve', avatar: 'https://img.example/a.png' },
      { displayName: 'Eve', avatar: '' },
    ]);
  });
});

describe('saved noise suppression', () => {
  const effects = (r: Rig): string[] => {
    const seen: string[] = [];
    r.runtime.bus.on('media.effect', (e) => {
      if (e.effect === 'noise') seen.push(e.value);
    });
    return seen;
  };

  it('a saved "on" is asked of the suppressor when the room page starts the visit', async () => {
    settingsStore.getState().set('noiseSuppression', 'rnnoise');
    const r = (rig = bootRig([], { noise: true }));
    const seen = effects(r);
    await r.runtime.prejoinMedia.startMic();
    await settle();
    expect(seen).toEqual([]); // the prejoin does not decide
    r.runtime.session.start({ roomId: 'room-1', name: 'Ada' });
    await settle(400);
    expect(seen.length).toBeGreaterThan(0);
    expect(['rnnoise', 'native']).toContain(seen.at(-1));
  });

  it('a join parameter that says off wins over the saved choice', async () => {
    settingsStore.getState().set('noiseSuppression', 'rnnoise');
    const r = (rig = bootRig([], { noise: true }));
    const seen = effects(r);
    await r.runtime.prejoinMedia.startMic();
    r.runtime.session.start({ roomId: 'room-1', name: 'Ada', noiseSuppression: false });
    await settle(400);
    expect(seen.filter((v) => v !== 'off')).toEqual([]);
  });

  it('with the setting off nothing is asked of the suppressor', async () => {
    const r = (rig = bootRig([], { noise: true }));
    const seen = effects(r);
    await r.runtime.prejoinMedia.startMic();
    r.runtime.session.start({ roomId: 'room-1', name: 'Ada' });
    await settle(400);
    expect(seen).toEqual([]);
  });
});

describe('video quality', () => {
  it('the saved quality and rate are used by the first camera of the visit', async () => {
    settingsStore.getState().set('videoQuality', 'fhd');
    settingsStore.getState().set('videoFps', 60);
    const r = (rig = bootRig());
    await r.runtime.prejoinMedia.startCam();
    await settle();
    const video = r.devices.calls.find((c) => c.video !== undefined)?.video;
    expect(video).toMatchObject({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } });
  });

  it('a change reaches the live camera as constraints, without a new capture', async () => {
    const r = (rig = bootRig());
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    const before = r.devices.calls.length;
    const track = r.devices.tracks.find((t) => t.kind === 'video');
    expect(track).toBeDefined();
    const p = settingsServices.setVideoQuality('uhd', 15);
    await settle();
    await p;
    expect(track?.applied.at(-1)).toMatchObject({ width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 15 } });
    expect(r.devices.calls.length).toBe(before);
  });
});
