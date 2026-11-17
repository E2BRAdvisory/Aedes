import { describe, expect, it } from 'vitest';

import { AudioMixer, isRnnoiseCompatible } from './audioMix';
import { AudioUnlock, UNLOCK_GESTURES } from './audioUnlock';
import { DeviceWatcher } from './devices';
import { FakeAudioContext, FakeEventTarget, FakeMediaDevices, FakeStream, FakeTimers, FakeTrack, info } from './testing/fakes';
import { DESKTOP_PLATFORM } from './types';

describe('AudioMixer', () => {
  it('mixes streams with audio, ignores video-only, and releases everything on dispose', () => {
    const ctx = new FakeAudioContext();
    const mixer = new AudioMixer(() => ctx.asContext());
    const a = new FakeStream([new FakeTrack('audio')]).asStream();
    expect(mixer.add('mic', a)).toBe(true);
    expect(mixer.add('v', new FakeStream([new FakeTrack('video')]).asStream())).toBe(false);
    mixer.add('tab', a);
    expect(mixer.size).toBe(2);
    const mixed = ctx.destinations[0]?.stream;
    mixer.remove('tab');
    expect(ctx.sources[1]?.disconnected).toBe(true);
    mixer.dispose();
    mixer.dispose();
    expect(mixed?.tracks.every((t) => t.readyState === 'ended')).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(mixer.add('x', a)).toBe(false);
  });

  it('replacing a key disconnects the previous source', () => {
    const ctx = new FakeAudioContext();
    const mixer = new AudioMixer(() => ctx.asContext());
    const a = new FakeStream([new FakeTrack('audio')]).asStream();
    mixer.add('k', a);
    mixer.add('k', a);
    expect(ctx.sources[0]?.disconnected).toBe(true);
    expect(mixer.size).toBe(1);
    mixer.dispose();
  });

  it('flags a context that cannot run RNNoise (non 48 kHz, e.g. iOS)', () => {
    expect(isRnnoiseCompatible({ sampleRate: 48000 })).toBe(true);
    expect(isRnnoiseCompatible({ sampleRate: 44100 })).toBe(false);
  });
});

describe('AudioUnlock', () => {
  function setup() {
    const target = new FakeEventTarget();
    const blocked: boolean[] = [];
    const u = new AudioUnlock({ target, onBlockedChange: (b) => blocked.push(b) });
    return { target, blocked, u };
  }

  it('a rejected play() blocks, listens on capture gestures and unlocks on the first gesture', async () => {
    const { target, blocked, u } = setup();
    let allowed = false;
    const el = { play: () => (allowed ? Promise.resolve() : Promise.reject(new DOMException('x', 'NotAllowedError'))) };
    expect(await u.play(el)).toBe(false);
    expect(u.blocked).toBe(true);
    for (const g of UNLOCK_GESTURES) expect(target.listeners.get(g)?.size).toBe(1);
    expect(target.listeners.get('visibilitychange')?.size).toBe(1);
    allowed = true;
    target.fire('pointerup');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(u.blocked).toBe(false);
    expect(target.count()).toBe(0);
    expect(blocked).toEqual([true, false]);
  });

  it('resumes a suspended AudioContext on gesture; still-suspended stays blocked', async () => {
    const { target, u } = setup();
    const ctx = new FakeAudioContext();
    ctx.state = 'suspended';
    ctx.resumeLeavesSuspended = true;
    u.watchContext(ctx.asContext());
    await u.unlock();
    expect(u.blocked).toBe(true);
    ctx.resumeLeavesSuspended = false;
    target.fire('click');
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.resumeCalls).toBe(2);
    expect(u.blocked).toBe(false);
  });

  it('visibilitychange retries unless hidden; forget and dispose drop listeners', async () => {
    const target = new FakeEventTarget();
    let hidden = true;
    const u = new AudioUnlock({ target, isHidden: () => hidden });
    const ctx = new FakeAudioContext();
    ctx.state = 'suspended';
    u.watchContext(ctx.asContext());
    target.fire('visibilitychange');
    await Promise.resolve();
    expect(ctx.resumeCalls).toBe(0);
    hidden = false;
    target.fire('visibilitychange');
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.resumeCalls).toBe(1);

    const c2 = new FakeAudioContext();
    c2.state = 'suspended';
    u.watchContext(c2.asContext());
    expect(target.count()).toBeGreaterThan(0);
    u.dispose();
    expect(target.count()).toBe(0);
    u.dispose();
  });

  it('forget removes a context so no listener lingers', () => {
    const { target, u } = setup();
    const ctx = new FakeAudioContext();
    ctx.state = 'suspended';
    u.watchContext(ctx.asContext());
    u.forget(ctx.asContext());
    expect(target.count()).toBe(0);
  });
});

describe('DeviceWatcher', () => {
  it('debounces devicechange (desktop 0.5 s), refreshes once and removes the listener', async () => {
    const md = new FakeMediaDevices();
    md.devices = [info('audioinput', 'a')];
    const timers = new FakeTimers();
    const seen: number[] = [];
    const w = new DeviceWatcher({ mediaDevices: md.asDevices(), platform: DESKTOP_PLATFORM, timers, onDevices: (l) => seen.push(l.audioinput.length) });
    md.fireDeviceChange();
    timers.advance(300);
    md.fireDeviceChange();
    timers.advance(1499);
    expect(seen).toEqual([]);
    timers.advance(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual([1]);
    md.fireDeviceChange();
    w.dispose();
    expect(timers.pendingCount).toBe(0);
    expect(md.listenerCount()).toBe(0);
    expect(await w.refresh()).toBeNull();
  });

  it('refresh never rejects when enumerateDevices fails', async () => {
    const md = new FakeMediaDevices();
    md.enumerateDevices = () => Promise.reject(new Error('x'));
    const w = new DeviceWatcher({ mediaDevices: md.asDevices(), platform: DESKTOP_PLATFORM, onDevices: () => undefined });
    expect(await w.refresh()).toBeNull();
    w.dispose();
  });
});
