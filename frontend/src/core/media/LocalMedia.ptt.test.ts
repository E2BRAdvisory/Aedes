import { describe, expect, it } from 'vitest';

import { EventBus } from '../events/EventBus';
import { SinkController } from './sinkId';
import { LocalMedia } from './LocalMedia';
import type { FakeTrack } from './testing/fakes';
import { FakeAudioContext, FakeEventTarget, FakeMediaDevices, FakeTimers, info } from './testing/fakes';

/** Push-to-talk gate of the engine as P5-T23 uses it: one track, `enabled` flips, nothing is created or re-published. */
function setup() {
  FakeAudioContext.instances.length = 0;
  const md = new FakeMediaDevices();
  md.devices = [info('audioinput', 'mic1'), info('audiooutput', 'spk1')];
  const bus = new EventBus();
  const published: Array<FakeTrack | null> = [];
  const pttEvents: boolean[] = [];
  bus.on('media.ptt', (p) => pttEvents.push(p.pressed));
  const lm = new LocalMedia({
    bus,
    sink: new SinkController({ target: new FakeEventTarget() }),
    mediaDevices: md.asDevices(),
    timers: new FakeTimers(),
    createAudioContext: () => new FakeAudioContext().asContext(),
    // the port a noise suppressor wraps: it receives the raw track once and republishes its own processed track
    onTrackChange: (role, track) => {
      if (role === 'mic') published.push(track as unknown as FakeTrack | null);
    },
    onMicLevel: () => undefined,
  });
  return { lm, md, bus, published, pttEvents };
}

describe('LocalMedia push-to-talk gate', () => {
  it('keeps the microphone closed until pressed, and closes it on release', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const track = s.lm.getTrack('mic') as unknown as { enabled: boolean };
    expect(track.enabled).toBe(true);
    s.lm.setPushToTalk(true);
    expect(track.enabled).toBe(false);
    s.lm.pttPress(true);
    expect(track.enabled).toBe(true);
    s.lm.pttPress(false);
    expect(track.enabled).toBe(false);
    expect(s.pttEvents).toEqual([false, true, false]);
    s.lm.dispose();
  });

  it('acts on the same track: no new acquisition, no republishing (so it works under RNNoise and needs no renegotiation)', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    s.lm.setPushToTalk(true);
    const calls = s.md.calls.length;
    const published = s.published.length;
    for (let i = 0; i < 3; i++) {
      s.lm.pttPress(true);
      s.lm.pttPress(false);
    }
    expect(s.md.calls.length).toBe(calls);
    expect(s.published.length).toBe(published);
    s.lm.dispose();
  });

  it('never opens a microphone the user muted', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const track = s.lm.getTrack('mic') as unknown as { enabled: boolean };
    s.lm.setPushToTalk(true);
    s.lm.setMicEnabled(false);
    s.lm.pttPress(true);
    expect(track.enabled).toBe(false);
    s.lm.setMicEnabled(true);
    expect(track.enabled).toBe(true); // still held
    s.lm.pttPress(false);
    expect(track.enabled).toBe(false);
    s.lm.dispose();
  });

  it('switching push-to-talk off restores the mic to the user toggle, and a stuck press is dropped', async () => {
    const s = setup();
    await s.lm.startMic('mic1');
    const track = s.lm.getTrack('mic') as unknown as { enabled: boolean };
    s.lm.setPushToTalk(true);
    s.lm.pttPress(true);
    s.lm.setPushToTalk(false);
    expect(track.enabled).toBe(true);
    s.lm.pttPress(true);
    s.lm.pttPress(false);
    expect(track.enabled).toBe(true); // ignored when off
    s.lm.dispose();
  });
});

describe('LocalMedia publishes what the user wants apart from what is on the air', () => {
  it('media.local carries `wanted` for the mic, also when only the wish changes under push-to-talk', async () => {
    const s = setup();
    const seen: Array<{ enabled: boolean; wanted: boolean | undefined }> = [];
    s.bus.on('media.local', (p) => {
      if (p.role === 'mic') seen.push({ enabled: p.enabled, wanted: p.wanted });
    });
    await s.lm.startMic('mic1');
    s.lm.setPushToTalk(true); // gate closes: on air false, wanted still true
    s.lm.setMicEnabled(false); // wish changes while the gate is closed: still published
    s.lm.setMicEnabled(true);
    expect(seen).toEqual([
      { enabled: true, wanted: true },
      { enabled: false, wanted: true },
      { enabled: false, wanted: false },
      { enabled: false, wanted: true },
    ]);
    s.lm.dispose();
  });
});
