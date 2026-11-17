import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EventBus } from '../events/EventBus';
import { SinkController } from './sinkId';
import { LocalMedia, type LocalMediaOptions } from './LocalMedia';
import type { FakeStream, FakeTrack} from './testing/fakes';
import { domError, FakeAudioContext, FakeEventTarget, FakeMediaDevices, FakeTimers, info } from './testing/fakes';
import type { TransceiverRole } from './types';

type Change = [TransceiverRole, FakeTrack | null];

function setup(over: Partial<LocalMediaOptions> = {}) {
  FakeAudioContext.instances.length = 0;
  const md = new FakeMediaDevices();
  md.devices = [
    info('audioinput', 'default', 'Default'),
    info('audioinput', 'mic1'),
    info('audioinput', 'mic2'),
    info('videoinput', 'cam1'),
    info('videoinput', 'cam2'),
    info('audiooutput', 'spk1'),
  ];
  const sinkTarget = new FakeEventTarget();
  const bus = new EventBus();
  const timers = new FakeTimers();
  const changes: Change[] = [];
  const events: { type: string; payload: unknown }[] = [];
  for (const t of ['media.devices', 'media.selected', 'media.local', 'media.permission', 'media.ptt', 'media.notice'] as const) {
    bus.on(t, (payload) => events.push({ type: t, payload }));
  }
  const levels: number[] = [];
  const lm = new LocalMedia({
    bus,
    sink: new SinkController({ target: sinkTarget }),
    mediaDevices: md.asDevices(),
    timers,
    createAudioContext: () => new FakeAudioContext().asContext(),
    onTrackChange: (role, track) => changes.push([role, track as unknown as FakeTrack | null]),
    onMicLevel: (l) => levels.push(l),
    ...over,
  });
  const notices = () => events.filter((e) => e.type === 'media.notice').map((e) => (e.payload as { code: string }).code);
  return { sinkTarget, md, bus, timers, changes, events, lm, levels, notices };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('LocalMedia acquisition', () => {
  it('starts mic and cam, publishes through the port and emits media.local', async () => {
    const s = setup();
    const m = await s.lm.startMic('mic1');
    const c = await s.lm.startCam('cam1');
    expect(m.ok && c.ok).toBe(true);
    expect(s.changes.map(([r]) => r)).toEqual(['mic', 'cam']);
    expect(s.lm.getTrack('mic')).toBe(s.changes[0]?.[1]?.asTrack());
    expect(s.events.filter((e) => e.type === 'media.local')).toHaveLength(2);
    expect(s.events.some((e) => e.type === 'media.permission' && (e.payload as { state: string }).state === 'granted')).toBe(true);
    s.lm.dispose();
  });

  it('NotAllowedError: no retry, permission denied, error notice', async () => {
    const s = setup();
    s.md.handler = () => domError('NotAllowedError');
    const r = await s.lm.startMic('mic1');
    expect(r).toEqual({ ok: false, code: 'denied' });
    expect(s.md.calls).toHaveLength(1);
    expect(s.notices()).toEqual(['media.denied']);
    expect(s.events.some((e) => e.type === 'media.permission' && (e.payload as { state: string }).state === 'denied')).toBe(true);
    expect(s.md.liveTracks()).toHaveLength(0);
  });

  it.each([
    ['TypeError', 'type'],
    ['SecurityError', 'security'],
    ['WeirdError', 'unknown'],
  ] as const)('%s: no retry and a classified notice', async (name, code) => {
    const s = setup();
    s.md.handler = () => domError(name);
    expect(await s.lm.startCam('cam1')).toEqual({ ok: false, code });
    expect(s.md.calls).toHaveLength(1);
    expect(s.notices()).toEqual([`media.${code}`]);
  });

  it('NotFoundError relaxes the constraints rung by rung, then succeeds', async () => {
    const s = setup();
    s.md.handler = (c, n) => (n < 2 ? domError('OverconstrainedError', 'width') : s.md.fresh(c));
    const r = await s.lm.startCam('cam1');
    expect(r.ok).toBe(true);
    expect(s.md.calls).toHaveLength(3);
    const second = s.md.calls[1]?.video as MediaTrackConstraints;
    expect(second).not.toHaveProperty('frameRate');
    expect(s.notices()).toEqual([]);
  });

  it('OverconstrainedError on deviceId jumps to the rung without device', async () => {
    const s = setup();
    s.md.handler = (c) => {
      const v = c.video;
      return typeof v === 'object' && v.deviceId !== undefined ? domError('OverconstrainedError', 'deviceId') : s.md.fresh(c);
    };
    const r = await s.lm.startCam('gone');
    expect(r.ok).toBe(true);
    expect(s.md.calls.length).toBeLessThanOrEqual(2);
  });

  it('busy device: tries the next device (skipping aliases), warns, keeps the preference', async () => {
    const s = setup();
    s.md.handler = (c) => {
      const a = c.audio;
      const id = typeof a === 'object' && typeof a.deviceId === 'object' && !Array.isArray(a.deviceId) ? a.deviceId.exact : undefined;
      return id === 'mic1' ? domError('NotReadableError') : s.md.fresh(c);
    };
    const r = await s.lm.startMic('mic1');
    expect(r.ok).toBe(true);
    expect(s.lm.activeDeviceId('mic')).toBe('mic2');
    expect(s.notices()).toContain('media.device_busy');
    const tried = s.md.calls.map((c) => ((c.audio as MediaTrackConstraints).deviceId as { exact?: string } | undefined)?.exact);
    expect(tried).not.toContain('default');
    expect(s.events.some((e) => e.type === 'media.selected')).toBe(false);
  });

  it('every device busy: error after trying all, nothing left live', async () => {
    const s = setup();
    s.md.handler = () => domError('AbortError');
    const r = await s.lm.startMic('mic1');
    expect(r).toEqual({ ok: false, code: 'busy' });
    expect(s.notices()).toEqual(['media.busy']);
  });

  it('reports unsupported without mediaDevices', async () => {
    const s = setup({ mediaDevices: undefined });
    expect(await s.lm.startMic()).toEqual({ ok: false, code: 'unsupported' });
    expect(s.events.some((e) => e.type === 'media.permission' && (e.payload as { state: string }).state === 'unavailable')).toBe(true);
  });

  it('enumerates with empty labels before permission and relabels after', async () => {
    const s = setup();
    s.md.devices = [info('audioinput', '', ''), info('videoinput', '', '')];
    await s.lm.refreshDevices();
    expect((s.events.find((e) => e.type === 'media.devices')?.payload as { devices: { audioinput: unknown[] } }).devices.audioinput).toHaveLength(1);
    s.md.devices = [info('audioinput', 'mic1'), info('videoinput', 'cam1')];
    await s.lm.startMic();
    await flush();
    expect(s.lm.deviceLists.audioinput[0]?.label).toBe('mic1-label');
    s.lm.dispose();
  });
});

describe('LocalMedia concurrency and cleanup', () => {
  it('two quick selectDevice: the last wins, the older stream is stopped', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    s.md.handler = () => 'hold';
    const a = s.lm.selectDevice('mic', 'mic2');
    const b = s.lm.selectDevice('mic', 'mic1');
    await flush();
    expect(s.md.pending).toHaveLength(2);
    s.md.pending[1]?.resolve(); // newest first
    s.md.pending[0]?.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual({ ok: false, code: 'superseded' });
    expect(rb.ok).toBe(true);
    expect(s.md.liveTracks()).toHaveLength(1);
    expect(s.lm.activeDeviceId('mic')).toBe('mic1');
    s.lm.dispose();
    expect(s.md.liveTracks()).toHaveLength(0);
  });

  it('device switch: new track is published before the old one is stopped', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    const old = s.lm.getTrack('cam') as unknown as FakeTrack;
    let stoppedAtPublish: boolean | null = null;
    const lm = s.lm;
    const orig = s.changes.push.bind(s.changes);
    s.changes.push = (...items: Change[]) => {
      stoppedAtPublish = old.readyState === 'ended';
      return orig(...items);
    };
    await lm.selectDevice('cam', 'cam2');
    expect(stoppedAtPublish).toBe(false);
    expect(old.readyState).toBe('ended');
    expect(old.listenerCount()).toBe(0);
    s.lm.dispose();
  });

  it('a failed switch keeps the old track alive', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    const old = s.lm.getTrack('cam') as unknown as FakeTrack;
    s.md.handler = () => domError('NotAllowedError');
    const r = await s.lm.selectDevice('cam', 'cam2');
    expect(r.ok).toBe(false);
    expect(old.readyState).toBe('live');
    s.lm.dispose();
  });

  it('stop during a getUserMedia in flight discards the late stream', async () => {
    const s = setup();
    s.md.handler = () => 'hold';
    const p = s.lm.startCam('cam1');
    await flush();
    s.lm.stopCam();
    s.md.pending[0]?.resolve();
    expect(await p).toEqual({ ok: false, code: 'superseded' });
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.lm.getTrack('cam')).toBeNull();
  });

  it('dispose during a getUserMedia in flight leaves no live track', async () => {
    const s = setup();
    s.md.handler = () => 'hold';
    const p = s.lm.startMic();
    await flush();
    s.lm.dispose();
    s.md.pending[0]?.resolve();
    expect((await p).ok).toBe(false);
    expect(s.md.liveTracks()).toHaveLength(0);
  });

  it('dispose: stops every track, publishes null, removes listeners and closes the meter context', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    await s.lm.startCam('cam1');
    await s.lm.startScreen({ quality: 'native', audio: true });
    await flush();
    expect(s.md.listenerCount()).toBe(1);
    s.lm.dispose();
    s.lm.dispose();
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.md.tracks.every((t) => t.listenerCount() === 0)).toBe(true);
    expect(s.md.listenerCount()).toBe(0);
    expect(s.changes.filter(([, t]) => t === null).map(([r]) => r).sort()).toEqual(['cam', 'mic', 'screen', 'screen-audio']);
    expect(FakeAudioContext.instances.every((c) => c.closed)).toBe(true);
    expect(await s.lm.startMic()).toEqual({ ok: false, code: 'superseded' });
    expect(s.timers.pendingCount).toBe(0);
  });

  it('camera off stops the track; mic off only disables it', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    await s.lm.startCam('cam1');
    const mic = s.lm.getTrack('mic') as unknown as FakeTrack;
    const cam = s.lm.getTrack('cam') as unknown as FakeTrack;
    s.lm.setMicEnabled(false);
    expect(mic.enabled).toBe(false);
    expect(mic.readyState).toBe('live');
    s.lm.stopCam();
    expect(cam.readyState).toBe('ended');
    expect(s.changes.at(-1)).toEqual(['cam', null]);
    s.lm.dispose();
  });
});

describe('LocalMedia device loss', () => {
  it('mic track ended: reacquires, at most twice, then reports the loss', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const first = s.lm.getTrack('mic') as unknown as FakeTrack;
    first.end();
    await flush();
    const second = s.lm.getTrack('mic') as unknown as FakeTrack;
    expect(second).not.toBe(first);
    expect(second.readyState).toBe('live');
    second.end();
    await flush();
    (s.lm.getTrack('mic') as unknown as FakeTrack).end();
    await flush();
    expect(s.lm.getTrack('mic')).toBeNull();
    expect(s.notices()).toContain('media.device_lost');
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.changes.at(-1)).toEqual(['mic', null]);
  });

  it('camera ended: stopped, published null, notice', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    (s.lm.getTrack('cam') as unknown as FakeTrack).end();
    await flush();
    expect(s.lm.getTrack('cam')).toBeNull();
    expect(s.changes.at(-1)).toEqual(['cam', null]);
    expect(s.notices()).toContain('media.device_lost');
  });

  it('hot removal found by devicechange (debounced), even without an ended event', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    await flush();
    s.md.devices = s.md.devices.filter((d) => d.deviceId !== 'cam1');
    s.md.fireDeviceChange();
    s.md.fireDeviceChange();
    s.timers.advance(1499);
    await flush();
    expect(s.lm.getTrack('cam')).not.toBeNull();
    s.timers.advance(1);
    await flush();
    expect(s.lm.getTrack('cam')).toBeNull();
    expect(s.notices()).toContain('media.device_lost');
  });

  it('a stale ended event of a replaced track is ignored', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const old = s.lm.getTrack('mic') as unknown as FakeTrack;
    await s.lm.selectDevice('mic', 'mic2');
    const cur = s.lm.getTrack('mic');
    old.dispatch('ended');
    await flush();
    expect(s.lm.getTrack('mic')).toBe(cur);
    s.lm.dispose();
  });
});

describe('LocalMedia options', () => {
  it('push-to-talk gates the mic and emits media.ptt', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const mic = s.lm.getTrack('mic') as unknown as FakeTrack;
    s.lm.setPushToTalk(true);
    expect(mic.enabled).toBe(false);
    s.lm.pttPress(true);
    expect(mic.enabled).toBe(true);
    s.lm.pttPress(false);
    expect(mic.enabled).toBe(false);
    expect(s.events.filter((e) => e.type === 'media.ptt').map((e) => (e.payload as { pressed: boolean }).pressed)).toEqual([false, true, false]);
    s.lm.setPushToTalk(false);
    expect(mic.enabled).toBe(true);
    s.lm.setMicEnabled(false);
    s.lm.pttPress(true); // ignored: PTT is off
    expect(mic.enabled).toBe(false);
    s.lm.dispose();
  });

  it('Bluetooth warning once per device', async () => {
    const s = setup();
    s.md.trackLabel = 'AirPods (Bluetooth)';
    await s.lm.startMic('mic1');
    await s.lm.selectDevice('mic', 'mic1');
    await s.lm.selectDevice('mic', 'mic1');
    expect(s.notices().filter((c) => c === 'media.bluetooth_mic')).toHaveLength(1);
    s.lm.dispose();
  });

  it('setVideoQuality applies constraints in place; falls back to re-acquire; Firefox re-acquires', async () => {
    const s = setup();
    await s.lm.startCam('cam1');
    const cam = s.lm.getTrack('cam') as unknown as FakeTrack;
    await s.lm.setVideoQuality('fhd', 60);
    expect(cam.applied).toHaveLength(1);
    expect(cam.applied[0]).not.toHaveProperty('deviceId');
    expect(s.lm.getTrack('cam')).toBe(cam.asTrack());
    cam.applyResult = 'reject';
    await s.lm.setVideoQuality('vga', 15);
    expect(s.lm.getTrack('cam')).not.toBe(cam.asTrack());
    expect(cam.readyState).toBe('ended');
    s.lm.dispose();

    const f = setup({ firefox: true });
    await f.lm.startCam('cam1');
    const before = f.lm.getTrack('cam');
    await f.lm.setVideoQuality('hd', 15);
    expect(f.lm.getTrack('cam')).not.toBe(before);
    f.lm.dispose();
  });

  it('setAudioProcessing applies constraints in place', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const mic = s.lm.getTrack('mic') as unknown as FakeTrack;
    await s.lm.setAudioProcessing({ rnnoiseActive: true });
    expect(mic.applied[0]).toMatchObject({ noiseSuppression: false });
    s.lm.dispose();
  });

  it('restoreSelection stores the preference used by the next start; speaker goes to the sink', async () => {
    const s = setup();
    s.lm.restoreSelection({ cam: 'cam2', mic: null });
    await s.lm.startCam();
    expect(s.lm.activeDeviceId('cam')).toBe('cam2');
    s.lm.dispose();
  });

  it('selectDevice for a stopped slot only records the preference', async () => {
    const s = setup();
    const r = await s.lm.selectDevice('cam', 'cam2');
    expect(r.ok).toBe(true);
    expect(s.md.calls).toHaveLength(0);
    expect(s.events.some((e) => e.type === 'media.selected')).toBe(true);
  });

  it('mute by the system produces a notice and the listener is removed on stop', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const mic = s.lm.getTrack('mic') as unknown as FakeTrack;
    mic.dispatch('mute');
    expect(s.notices()).toContain('media.mic_muted_by_system');
    s.lm.stopMic();
    expect(mic.listenerCount()).toBe(0);
  });
});

describe('LocalMedia screen share', () => {
  it('publishes screen and screen-audio, sets contentHint detail, and stops cleanly', async () => {
    const s = setup();
    const r = await s.lm.startScreen({ quality: 'max', audio: true });
    expect(r.ok).toBe(true);
    const cap = s.md.displayStreams[0];
    expect(cap?.tracks[0]?.contentHint).toBe('detail');
    expect(s.changes.map(([r2]) => r2)).toEqual(['screen', 'screen-audio']);
    expect(s.lm.isScreenSharing).toBe(true);
    s.lm.stopScreen();
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.changes.slice(-2)).toEqual([['screen', null], ['screen-audio', null]]);
    expect(s.lm.isScreenSharing).toBe(false);
  });

  it('browser "Stop sharing" (ended) runs the stop flow', async () => {
    const s = setup();
    await s.lm.startScreen({ quality: 'native', audio: true });
    s.md.displayStreams[0]?.tracks[0]?.end();
    expect(s.lm.isScreenSharing).toBe(false);
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.changes.slice(-2).map(([r]) => r)).toEqual(['screen', 'screen-audio']);
    expect(s.events.at(-1)).toMatchObject({ type: 'media.local', payload: { role: 'screen', stream: null } });
  });

  it('audio-only end releases only screen-audio', async () => {
    const s = setup();
    await s.lm.startScreen({ quality: 'native', audio: true });
    s.md.displayStreams[0]?.tracks[1]?.end();
    expect(s.changes.at(-1)).toEqual(['screen-audio', null]);
    expect(s.lm.isScreenSharing).toBe(true);
    s.lm.dispose();
  });

  it('cancelled picker: warn notice, permission denied, not sharing', async () => {
    const s = setup();
    s.md.displayHandler = () => domError('NotAllowedError');
    expect(await s.lm.startScreen({ quality: 'native', audio: false })).toEqual({ ok: false, code: 'denied' });
    expect(s.notices()).toEqual(['media.screen_denied']);
    expect(s.lm.isScreenSharing).toBe(false);
  });

  it('requires transient activation when the browser reports it', async () => {
    const s = setup({ userActivation: { isActive: false } });
    expect(await s.lm.startScreen({ quality: 'native', audio: false })).toEqual({ ok: false, code: 'activation' });
    expect(s.notices()).toEqual(['media.activation']);
  });

  it('stop during an open picker discards the late stream', async () => {
    const s = setup();
    s.md.displayHandler = () => 'hold';
    const p = s.lm.startScreen({ quality: 'native', audio: false });
    await flush();
    s.lm.stopScreen();
    s.md.displayPending[0]?.resolve();
    expect(await p).toEqual({ ok: false, code: 'superseded' });
    expect(s.md.liveTracks()).toHaveLength(0);
    expect(s.lm.isScreenSharing).toBe(false);
  });

  it('restarting acquires the new capture before stopping the old one', async () => {
    const s = setup();
    await s.lm.startScreen({ quality: 'native', audio: true });
    const first = s.md.displayStreams[0] as FakeStream;
    await s.lm.startScreen({ quality: 'native', audio: true });
    expect(first.tracks.every((t) => t.readyState === 'ended' && t.listenerCount() === 0)).toBe(true);
    expect(s.md.liveTracks()).toHaveLength(2);
    s.lm.dispose();
    expect(s.md.liveTracks()).toHaveLength(0);
  });

  it('unsupported getDisplayMedia', async () => {
    const s = setup();
    (s.md as { getDisplayMedia?: unknown }).getDisplayMedia = undefined;
    expect(await s.lm.startScreen({ quality: 'native', audio: false })).toEqual({ ok: false, code: 'unsupported' });
  });
});

describe('LocalMedia mic level meter', () => {
  it('uses the AudioWorklet module, releases it on stop and stays idle afterwards', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    await flush();
    const ctx = FakeAudioContext.instances[0];
    expect(ctx?.modules).toEqual(['/worklets/volume-meter.js']);
    s.lm.stopMic();
    expect(ctx?.closed).toBe(false); // one context for the meter's life
    expect(s.levels.at(-1)).toBe(0);
    s.lm.dispose();
    expect(ctx?.closed).toBe(true);
  });
});

describe('LocalMedia start/select/stop races', () => {
  for (const [slot, start, get] of [
    ['mic', 'startMic', 'mic'],
    ['cam', 'startCam', 'cam'],
  ] as const) {
    describe(slot, () => {
      it('selectDevice during a start replaces it: the slot ends on the chosen device', async () => {
        const s = setup();
        s.md.handler = () => 'hold';
        const p = s.lm[start]();
        await flush();
        const sel = s.lm.selectDevice(slot, slot === 'mic' ? 'mic2' : 'cam2');
        await flush();
        s.md.pending[1]?.resolve();
        s.md.pending[0]?.resolve();
        expect(await p).toEqual({ ok: false, code: 'superseded' });
        expect((await sel).ok).toBe(true);
        expect(s.lm.activeDeviceId(slot)).toBe(slot === 'mic' ? 'mic2' : 'cam2');
        expect(s.changes.filter(([r]) => r === get)).toHaveLength(1);
        expect(s.md.liveTracks()).toHaveLength(1);
        s.lm.dispose();
        expect(s.md.liveTracks()).toHaveLength(0);
      });

      it('selectDevice twice during a start: last wins', async () => {
        const s = setup();
        s.md.handler = () => 'hold';
        const p = s.lm[start]();
        await flush();
        const a = s.lm.selectDevice(slot, slot === 'mic' ? 'mic1' : 'cam1');
        await flush();
        const b = s.lm.selectDevice(slot, slot === 'mic' ? 'mic2' : 'cam2');
        await flush();
        for (const c of [...s.md.pending].reverse()) c.resolve();
        await Promise.all([p, a]);
        expect((await b).ok).toBe(true);
        expect(s.lm.activeDeviceId(slot)).toBe(slot === 'mic' ? 'mic2' : 'cam2');
        expect(s.md.liveTracks()).toHaveLength(1);
        s.lm.dispose();
      });

      it('stop during a start (even after a select) keeps the slot off and stops late streams', async () => {
        const s = setup();
        s.md.handler = () => 'hold';
        const p = s.lm[start]();
        await flush();
        const sel = s.lm.selectDevice(slot, slot === 'mic' ? 'mic2' : 'cam2');
        await flush();
        if (slot === 'mic') s.lm.stopMic();
        else s.lm.stopCam();
        for (const c of s.md.pending) c.resolve();
        await Promise.all([p, sel]);
        expect(s.lm.getTrack(get)).toBeNull();
        expect(s.md.liveTracks()).toHaveLength(0);
      });

      it('dispose during start + select leaves nothing live', async () => {
        const s = setup();
        s.md.handler = () => 'hold';
        const p = s.lm[start]();
        await flush();
        const sel = s.lm.selectDevice(slot, slot === 'mic' ? 'mic2' : 'cam2');
        await flush();
        s.lm.dispose();
        for (const c of s.md.pending) c.resolve();
        await Promise.all([p, sel]);
        expect(s.md.liveTracks()).toHaveLength(0);
      });
    });
  }
});

describe('LocalMedia recovery budget and notices', () => {
  it('the mic recovery budget (2 consecutive) is restored after a stable period', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    for (let i = 0; i < 2; i++) {
      (s.lm.getTrack('mic') as unknown as FakeTrack).end();
      await flush();
    }
    s.timers.advance(10_000);
    for (let i = 0; i < 2; i++) {
      (s.lm.getTrack('mic') as unknown as FakeTrack).end();
      await flush();
      expect(s.lm.getTrack('mic')).not.toBeNull();
    }
    expect(s.notices()).not.toContain('media.device_lost');
    s.lm.dispose();
    expect(s.timers.pendingCount).toBe(0);
  });

  it('without a stable period the third loss in a row gives up', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    for (let i = 0; i < 3; i++) {
      (s.lm.getTrack('mic') as unknown as FakeTrack | null)?.end();
      await flush();
    }
    expect(s.lm.getTrack('mic')).toBeNull();
  });

  it('permission revoked while recovering: only the denial, no device_lost', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    s.md.handler = () => domError('NotAllowedError');
    (s.lm.getTrack('mic') as unknown as FakeTrack).end();
    await flush();
    expect(s.notices()).toEqual(['media.denied']);
    expect(s.lm.getTrack('mic')).toBeNull();
    expect(s.changes.at(-1)).toEqual(['mic', null]);
    expect(s.md.liveTracks()).toHaveLength(0);
  });

  it('every notice code has an English text in toasts.json', () => {
    const toasts = JSON.parse(readFileSync('public/lang/en/toasts.json', 'utf8')) as Record<string, string>;
    const full = readFileSync('src/core/media/LocalMedia.ts', 'utf8');
    const src = full.slice(full.indexOf('const MESSAGES'), full.indexOf('};', full.indexOf('const MESSAGES')));
    const codes = [...src.matchAll(/^\s*'(media\.[a-z_]+)':/gm)].map((m) => m[1] as string);
    expect(codes.length).toBeGreaterThan(10);
    for (const c of new Set(codes)) expect(toasts[`notice.${c}`], c).toBeTypeOf('string');
  });
});

describe('no unhandled rejections', () => {
  const seen: unknown[] = [];
  const onRej = (e: unknown): void => {
    seen.push(e);
  };
  beforeEach(() => {
    seen.length = 0;
    process.on('unhandledRejection', onRej);
  });
  afterEach(() => {
    process.off('unhandledRejection', onRej);
  });

  it('concurrent starts, selects, failures, stops and dispose never leave a rejected promise', async () => {
    const s = setup();
    let n = 0;
    s.md.handler = (c) => (n++ % 3 === 0 ? domError('NotReadableError') : n % 3 === 1 ? 'hold' : s.md.fresh(c));
    const ps = [s.lm.startMic('mic1'), s.lm.startCam('cam1'), s.lm.selectDevice('mic', 'mic2'), s.lm.startScreen({ quality: 'native', audio: true })];
    await flush();
    s.lm.stopCam();
    for (const c of s.md.pending) c.reject(domError('AbortError'));
    s.lm.dispose();
    await Promise.allSettled(ps);
    await new Promise((r) => setTimeout(r, 5));
    expect(seen).toEqual([]);
  });
});

describe('LocalMedia meter and speaker (review 2)', () => {
  it('a disabled mic stops the meter (level 0, no 10 Hz work) and re-enabling restarts it; PTT too', async () => {
    const s = setup({ createAudioContext: () => { const c = new FakeAudioContext(); c.audioWorklet = undefined; return c.asContext(); } });
    await s.lm.startMic('mic1');
    await flush();
    s.timers.advance(200);
    expect(s.levels.filter((l) => l > 0).length).toBeGreaterThan(0);
    s.lm.setMicEnabled(false);
    expect(s.levels.at(-1)).toBe(0);
    const n = s.levels.length;
    s.timers.advance(1000);
    expect(s.levels).toHaveLength(n);
    expect(s.timers.pendingCount).toBe(0);
    s.lm.setMicEnabled(true);
    await flush();
    s.timers.advance(200);
    expect(s.levels.length).toBeGreaterThan(n);
    s.lm.setPushToTalk(true);
    const m = s.levels.length;
    s.timers.advance(500);
    expect(s.levels).toHaveLength(m); // PTT idle: meter stopped
    s.lm.pttPress(true);
    await flush();
    s.timers.advance(200);
    expect(s.levels.length).toBeGreaterThan(m);
    s.lm.dispose();
  });

  it('a deferred speaker change is applied on a user gesture on the sink target', async () => {
    const act = { isActive: false };
    const target = new FakeEventTarget();
    const sink = new SinkController({ target, userActivation: act });
    const s = setup({ sink });
    const out = { setSinkId: () => Promise.resolve() };
    s.lm.registerOutput(out);
    const p = s.lm.selectSpeaker('spk1');
    await flush();
    target.fire('click');
    expect(await p).toBe(true);
    expect(s.events.some((e) => e.type === 'media.selected' && (e.payload as { speaker?: string }).speaker === 'spk1')).toBe(true);
    expect(target.count()).toBe(0);
    s.lm.dispose();
  });
});
