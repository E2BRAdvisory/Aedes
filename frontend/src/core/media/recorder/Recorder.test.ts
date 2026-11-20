import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventBus, type CoreEvents } from '../../events/EventBus';
import { DESKTOP_PLATFORM, type PlatformInfo } from '../types';
import { domError, FakeStream, FakeTrack } from '../testing/fakes';
import { Recorder, RECORDING_TIMESLICE_MS, recordingDisplayConstraints, type RecorderOptions, type RemoteAudio } from './Recorder';
import { FakeMixer, FakeRecorder, FakeSink } from './testing/recorderFakes';

// ---- fakes (see testing/recorderFakes.ts) ---------------------------------------------------------------------------

interface Rig {
  rec: Recorder;
  bus: EventBus;
  clock: { t: number };
  recorders: FakeRecorder[];
  mixers: FakeMixer[];
  sinks: FakeSink[];
  announces: boolean[];
  notices: CoreEvents['media.notice'][];
  states: CoreEvents['media.recording'][];
  remote: RemoteAudio[];
  supported: Set<string>;
  cam: FakeTrack;
  mic: FakeTrack;
  displayCalls: number;
  displayArgs: unknown[];
  displayHandler: () => FakeStream | Error;
  openSink: () => Promise<FakeSink | 'cancelled'>;
  active: { isActive: boolean };
}

function rig(options: { platform?: PlatformInfo; supported?: boolean; recorderFactory?: (stream: MediaStream, o: { mimeType?: string }) => FakeRecorder } = {}): Rig {
  const bus = new EventBus();
  const clock = { t: 1_000_000 };
  const r = {
    bus,
    clock,
    recorders: [] as FakeRecorder[],
    mixers: [] as FakeMixer[],
    sinks: [] as FakeSink[],
    announces: [] as boolean[],
    notices: [] as CoreEvents['media.notice'][],
    states: [] as CoreEvents['media.recording'][],
    remote: [] as RemoteAudio[],
    supported: new Set<string>(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']),
    cam: new FakeTrack('video', 'cam'),
    mic: new FakeTrack('audio', 'mic'),
    displayCalls: 0,
    displayArgs: [] as unknown[],
    displayHandler: (): FakeStream | Error => new FakeStream([new FakeTrack('video', 'screen'), new FakeTrack('audio', 'tab')]),
    openSink: (): Promise<FakeSink | 'cancelled'> => {
      const s = new FakeSink();
      r.sinks.push(s);
      return Promise.resolve(s);
    },
    active: { isActive: true },
  } as unknown as Rig;
  bus.on('media.notice', (n) => r.notices.push(n));
  bus.on('media.recording', (s) => r.states.push(s));
  const opts: RecorderOptions = {
    bus,
    platform: options.platform ?? DESKTOP_PLATFORM,
    supported: options.supported ?? true,
    mediaDevices: {
      getDisplayMedia: (constraints) => {
        r.displayCalls++;
        r.displayArgs.push(constraints);
        const v = r.displayHandler();
        return v instanceof Error ? Promise.reject(v) : Promise.resolve(v.asStream());
      },
    },
    userActivation: r.active,
    createMediaRecorder: (stream, o) => {
      const fr = options.recorderFactory ? options.recorderFactory(stream, o) : new FakeRecorder(stream, o);
      r.recorders.push(fr);
      return fr;
    },
    isTypeSupported: (m) => r.supported.has(m),
    createMixer: () => {
      const m = new FakeMixer();
      r.mixers.push(m);
      return m;
    },
    createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
    openSink: () => r.openSink(),
    remoteAudio: () => r.remote,
    announce: (on) => r.announces.push(on),
    now: () => clock.t,
  };
  r.rec = new Recorder(opts);
  r.rec.setLocalTrack('cam', r.cam.asTrack());
  r.rec.setLocalTrack('mic', r.mic.asTrack());
  return r;
}

const remoteAudio = (peerId: string, role: 'mic' | 'screen' = 'mic', withAudio = true): RemoteAudio => ({
  peerId,
  role,
  stream: new FakeStream(withAudio ? [new FakeTrack('audio', peerId)] : [new FakeTrack('video', peerId)]).asStream(),
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

let r: Rig;
beforeEach(() => {
  r = rig();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---- start ---------------------------------------------------------------------------------------------------------

describe('Recorder: start', () => {
  it('records the camera at a 1 s timeslice with the first supported mime (vp9) and announces it', async () => {
    const out = await r.rec.start('camera');
    expect(out).toEqual({ ok: true, source: 'camera', mime: 'video/webm;codecs=vp9,opus', mode: 'disk' });
    const fr = r.recorders[0] as FakeRecorder;
    expect(fr.started).toBe(RECORDING_TIMESLICE_MS);
    expect(fr.started).toBe(1000);
    expect(fr.options.mimeType).toBe('video/webm;codecs=vp9,opus');
    // the recorded stream is the published camera track plus the mixed audio, never the raw microphone
    expect(fr.stream.getVideoTracks()[0]).toBe(r.cam.asTrack());
    expect(fr.stream.getAudioTracks()[0]).toBe((r.mixers[0] as FakeMixer).track.asTrack());
    expect(r.rec.getSnapshot()).toEqual({ state: 'recording', source: 'camera', mode: 'disk', mime: 'video/webm;codecs=vp9,opus' });
    expect(r.states).toEqual([{ state: 'recording', startedAt: 1_000_000, mime: 'video/webm;codecs=vp9,opus' }]);
    expect(r.announces).toEqual([true]);
    expect(r.displayCalls).toBe(0);
  });

  it.each([
    [['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'], 'video/webm;codecs=vp9,opus'],
    [['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'], 'video/webm;codecs=vp8,opus'],
    [['video/mp4'], 'video/mp4'],
  ])('mime choice by support %j -> %s', async (supported, expected) => {
    r.supported = new Set(supported);
    const out = await r.rec.start('camera');
    expect(out.ok && out.mime).toBe(expected);
  });

  it('lets the browser choose when no mime is reported as supported', async () => {
    r.supported = new Set();
    const out = await r.rec.start('camera');
    expect(out.ok).toBe(true);
    expect((r.recorders[0] as FakeRecorder).options).toEqual({});
  });

  it('desktop screen source: a NEW getDisplayMedia, its audio mixed, its tracks owned by the recording', async () => {
    const out = await r.rec.start('screen');
    expect(out.ok && out.source).toBe('screen');
    expect(r.displayCalls).toBe(1);
    expect((r.mixers[0] as FakeMixer).keys).toEqual(new Set(['local:mic', 'capture:audio']));
    const fr = r.recorders[0] as FakeRecorder;
    const captured = fr.stream.getVideoTracks()[0] as unknown as FakeTrack;
    expect(captured.readyState).toBe('live');
    await r.rec.stop();
    expect(captured.readyState).toBe('ended'); // tracks created for the recording are stopped
  });

  it('mobile is forced to the camera: no getDisplayMedia even when the screen is asked for', async () => {
    r = rig({ platform: { mobile: true, iosSafari: false } });
    const out = await r.rec.start('screen');
    expect(out.ok && out.source).toBe('camera');
    expect(r.displayCalls).toBe(0);
  });

  it('without a camera: not started, told to the user, nothing left open', async () => {
    r.rec.setLocalTrack('cam', null);
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'no-source' });
    expect(r.rec.getSnapshot().state).toBe('idle');
    expect(r.notices.map((n) => n.code)).toEqual(['recording.no_source']);
    expect(r.recorders).toHaveLength(0);
    expect(r.announces).toEqual([]);
  });

  it('a camera track that already ended is not recordable', async () => {
    r.cam.stop();
    expect((await r.rec.start('camera')).ok).toBe(false);
  });

  it('getDisplayMedia NotAllowedError: reported as denied, asked once, no capture left', async () => {
    r.displayHandler = () => domError('NotAllowedError');
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'screen-denied' });
    expect(r.displayCalls).toBe(1);
    expect(r.notices.map((n) => n.code)).toEqual(['recording.screen_denied']);
    expect(r.notices[0]?.source).toBe('screen');
    expect(r.mixers).toHaveLength(0);
  });

  it.each(['NotReadableError', 'AbortError', 'SecurityError'])('getDisplayMedia %s: reported as a failure of the screen, no retry', async (name) => {
    r.displayHandler = () => domError(name);
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'screen-failed' });
    expect(r.displayCalls).toBe(1);
    expect(r.notices.map((n) => n.code)).toEqual(['recording.screen_failed']);
  });

  it.each(['NotFoundError', 'OverconstrainedError', 'TypeError'])('getDisplayMedia %s: the constraints are relaxed once, to the video alone', async (name) => {
    let calls = 0;
    r.displayHandler = () => (++calls === 1 ? domError(name) : new FakeStream([new FakeTrack('video', 'screen')]));
    const out = await r.rec.start('screen');
    expect(out.ok).toBe(true);
    expect(r.displayArgs).toHaveLength(2);
    expect(r.displayArgs[1]).toEqual({ video: true, audio: false, selfBrowserSurface: 'exclude' });
    expect(r.notices).toEqual([]);
    await r.rec.stop();
  });

  it('a relaxed attempt that fails too is reported, and it is not repeated (denied is final even then)', async () => {
    r.displayHandler = () => domError('NotFoundError');
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'screen-failed' });
    expect(r.displayCalls).toBe(2);
    let calls = 0;
    const rg = rig();
    rg.displayHandler = () => domError(++calls === 1 ? 'TypeError' : 'NotAllowedError');
    expect(await rg.rec.start('screen')).toEqual({ ok: false, code: 'screen-denied' });
    expect(rg.displayCalls).toBe(2);
  });

  it('no relaxed attempt once the user activation is gone', async () => {
    r.displayHandler = () => {
      r.active.isActive = false; // the first picker consumed it
      return domError('TypeError');
    };
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'screen-failed' });
    expect(r.displayCalls).toBe(1);
  });

  it('screen capture without a video track: stops what it got and fails', async () => {
    const audioOnly = new FakeStream([new FakeTrack('audio', 'tab')]);
    r.displayHandler = () => audioOnly;
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'screen-failed' });
    expect(audioOnly.tracks[0]?.readyState).toBe('ended');
  });

  it('screen needs the user activation (the same rule as the screen share)', async () => {
    r.active.isActive = false;
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'activation' });
    expect(r.displayCalls).toBe(0);
    expect(r.notices.map((n) => n.code)).toEqual(['recording.activation']);
  });

  it('a browser without MediaRecorder: unsupported, no side effect', async () => {
    r = rig({ supported: false });
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'unsupported' });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.unsupported']);
    expect(r.mixers).toHaveLength(0);
  });

  it('a MediaRecorder constructor that throws: unsupported, mixer released', async () => {
    r = rig({
      recorderFactory: () => {
        throw domError('NotSupportedError');
      },
    });
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'unsupported' });
    expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
  });

  it('a recorder that cannot start: sink aborted, capture and mixer released', async () => {
    const capture = new FakeStream([new FakeTrack('video', 'screen')]);
    const rg = rig({
      recorderFactory: (s, o) => {
        const fr = new FakeRecorder(s, o);
        fr.startError = domError('InvalidStateError');
        return fr;
      },
    });
    rg.displayHandler = () => capture;
    expect(await rg.rec.start('screen')).toEqual({ ok: false, code: 'recorder' });
    expect((rg.sinks[0] as FakeSink).aborted).toBe(true);
    expect((rg.mixers[0] as FakeMixer).disposed).toBe(true);
    expect(capture.tracks[0]?.readyState).toBe('ended');
    expect(rg.rec.getSnapshot().state).toBe('idle');
  });

  it('closing the save dialog cancels quietly and releases the capture', async () => {
    const capture = new FakeStream([new FakeTrack('video', 'screen')]);
    r.displayHandler = () => capture;
    r.openSink = () => Promise.resolve('cancelled');
    expect(await r.rec.start('screen')).toEqual({ ok: false, code: 'cancelled' });
    expect(r.notices).toEqual([]);
    expect(capture.tracks[0]?.readyState).toBe('ended');
    expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
  });

  it('a sink that throws on open: failure, nothing leaks', async () => {
    r.openSink = () => Promise.reject(new Error('boom'));
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'recorder' });
    expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
  });

  it('the screen capture leaves out this page as a surface and the audio this page plays (the remote voices are mixed in by us)', async () => {
    await r.rec.start('screen');
    const c = r.displayArgs[0] as Record<string, unknown>;
    expect(c).toEqual(recordingDisplayConstraints());
    expect(c['selfBrowserSurface']).toBe('exclude');
    expect(c['audio']).toMatchObject({ restrictOwnAudio: true, echoCancellation: false });
    expect(c['video']).toBe(true);
    await r.rec.stop();
  });

  describe('while the save dialog is open', () => {
    const gated = () => {
      let open: () => void = () => undefined;
      const gate = new Promise<void>((res) => {
        open = res;
      });
      r.openSink = async () => {
        await gate;
        const s = new FakeSink();
        r.sinks.push(s);
        return s;
      };
      return open;
    };

    it('a camera track replaced meanwhile (background effect, device switch): not recorded, the old picture never reaches the file', async () => {
      const open = gated();
      const started = r.rec.start('camera');
      await flush();
      r.rec.setLocalTrack('cam', new FakeTrack('video', 'processed').asTrack());
      open();
      expect(await started).toEqual({ ok: false, code: 'source-changed' });
      expect(r.rec.getSnapshot().state).toBe('idle');
      expect((r.sinks[0] as FakeSink).aborted).toBe(true);
      expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
      expect(r.recorders.every((fr) => fr.started === undefined)).toBe(true);
      expect(r.notices.map((n) => n.code)).toEqual(['recording.camera_changed']);
      expect(r.announces).toEqual([]);
    });

    it('a camera turned off meanwhile: no source', async () => {
      const open = gated();
      const started = r.rec.start('camera');
      await flush();
      r.rec.setLocalTrack('cam', null);
      open();
      expect(await started).toEqual({ ok: false, code: 'no-source' });
      expect((r.sinks[0] as FakeSink).aborted).toBe(true);
    });

    it('the same camera track published again is fine', async () => {
      const open = gated();
      const started = r.rec.start('camera');
      await flush();
      r.rec.setLocalTrack('cam', r.cam.asTrack());
      open();
      expect((await started).ok).toBe(true);
      await r.rec.stop();
    });

    it('a microphone restarted meanwhile: the mix uses the new one, not the one captured before the dialog', async () => {
      const open = gated();
      const started = r.rec.start('camera');
      await flush();
      const fresh = new FakeTrack('audio', 'mic2');
      r.rec.setLocalTrack('mic', fresh.asTrack());
      open();
      expect((await started).ok).toBe(true);
      const used = (r.mixers[0] as FakeMixer).streams.get('local:mic') as unknown as FakeStream;
      expect(used.tracks[0]).toBe(fresh);
      await r.rec.stop();
    });

    it('a microphone stopped meanwhile leaves the mix without a local voice', async () => {
      const open = gated();
      const started = r.rec.start('camera');
      await flush();
      r.rec.setLocalTrack('mic', null);
      open();
      expect((await started).ok).toBe(true);
      expect((r.mixers[0] as FakeMixer).keys.has('local:mic')).toBe(false);
      await r.rec.stop();
    });
  });

  it('a second start while recording or starting is refused without a notice', async () => {
    const first = r.rec.start('camera');
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'busy' });
    expect((await first).ok).toBe(true);
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'busy' });
    expect(r.notices).toEqual([]);
    expect(r.recorders).toHaveLength(1);
  });

  it('stop() while the screen picker is open cancels the start and stops the capture that arrives later', async () => {
    const capture = new FakeStream([new FakeTrack('video', 'screen')]);
    let resolve: (s: FakeStream) => void = () => undefined;
    const pending = new Promise<FakeStream>((res) => {
      resolve = res;
    });
    const rg = rig();
    const rec = new Recorder({
      bus: rg.bus,
      platform: DESKTOP_PLATFORM,
      supported: true,
      mediaDevices: { getDisplayMedia: () => pending.then((s) => s.asStream()) },
      createMediaRecorder: (s, o) => new FakeRecorder(s, o),
      isTypeSupported: () => true,
      createMixer: () => new FakeMixer(),
      createStream: (t) => new FakeStream(t as unknown as FakeTrack[]).asStream(),
      openSink: () => Promise.resolve(new FakeSink()),
      remoteAudio: () => [],
      announce: () => undefined,
    });
    const started = rec.start('screen');
    expect(await rec.stop()).toBeNull();
    resolve(capture);
    expect(await started).toEqual({ ok: false, code: 'cancelled' });
    expect(capture.tracks[0]?.readyState).toBe('ended');
    expect(rec.getSnapshot().state).toBe('idle');
  });
});

// ---- the audio mix --------------------------------------------------------------------------------------------------

describe('Recorder: mixed audio', () => {
  it('mixes the local microphone and the remote participants present at the start', async () => {
    r.remote = [remoteAudio('p1'), remoteAudio('p2', 'screen')];
    await r.rec.start('camera');
    expect((r.mixers[0] as FakeMixer).keys).toEqual(new Set(['local:mic', 'remote:p1:mic', 'remote:p2:screen']));
  });

  it('remixes a late joiner and drops one that leaves, without interrupting the recording', async () => {
    await r.rec.start('camera');
    const mixer = r.mixers[0] as FakeMixer;
    const destination = mixer.track;
    const late = remoteAudio('late');
    r.bus.emit('peer.stream', { peerId: 'late', role: 'mic', stream: late.stream });
    expect(mixer.keys.has('remote:late:mic')).toBe(true);
    // its screen audio arrives later on another role
    r.bus.emit('peer.stream', { peerId: 'late', role: 'screen', stream: remoteAudio('late', 'screen').stream });
    expect(mixer.keys.has('remote:late:screen')).toBe(true);
    // the peer leaves: every node of that peer is removed
    r.bus.emit('room.peer.left', { payload: { peerId: 'late', reason: 'left' } } as unknown as CoreEvents['room.peer.left']);
    expect([...mixer.keys].filter((k) => k.startsWith('remote:late'))).toEqual([]);
    expect(r.rec.getSnapshot().state).toBe('recording');
    expect(destination.readyState).toBe('live'); // the destination track is the same one: nothing was lost
    expect(mixer.disposed).toBe(false);
  });

  it('a peer stream replaced by null (the remote stopped) is removed; a camera stream is never mixed', async () => {
    await r.rec.start('camera');
    const mixer = r.mixers[0] as FakeMixer;
    r.bus.emit('peer.stream', { peerId: 'p', role: 'mic', stream: remoteAudio('p').stream });
    r.bus.emit('peer.stream', { peerId: 'p', role: 'cam', stream: remoteAudio('p').stream });
    expect(mixer.keys.has('remote:p:cam')).toBe(false);
    r.bus.emit('peer.stream', { peerId: 'p', role: 'mic', stream: null });
    expect(mixer.keys.has('remote:p:mic')).toBe(false);
  });

  it('a peer stream that has no audio yet removes a stale node instead of keeping it', async () => {
    await r.rec.start('camera');
    const mixer = r.mixers[0] as FakeMixer;
    r.bus.emit('peer.stream', { peerId: 'p', role: 'mic', stream: remoteAudio('p').stream });
    expect(mixer.keys.has('remote:p:mic')).toBe(true);
    r.bus.emit('peer.stream', { peerId: 'p', role: 'mic', stream: remoteAudio('p', 'mic', false).stream });
    expect(mixer.keys.has('remote:p:mic')).toBe(false);
  });

  it('a restarted microphone replaces the old one in the mix (no new recording, no stop)', async () => {
    await r.rec.start('camera');
    const mixer = r.mixers[0] as FakeMixer;
    r.rec.setLocalTrack('mic', null);
    expect(mixer.keys.has('local:mic')).toBe(false);
    r.rec.setLocalTrack('mic', new FakeTrack('audio', 'mic2').asTrack());
    expect(mixer.keys.has('local:mic')).toBe(true);
    expect(r.rec.getSnapshot().state).toBe('recording');
  });

  it('events after the end change nothing (the listeners are gone)', async () => {
    await r.rec.start('camera');
    const mixer = r.mixers[0] as FakeMixer;
    await r.rec.stop();
    expect(r.bus.listenerCount('peer.stream')).toBe(0);
    expect(r.bus.listenerCount('room.peer.left')).toBe(0);
    expect(r.bus.listenerCount('room.joined')).toBe(0);
    expect(r.bus.listenerCount('room.exit')).toBe(0);
    r.bus.emit('peer.stream', { peerId: 'x', role: 'mic', stream: remoteAudio('x').stream });
    expect(mixer.keys.size).toBe(0);
  });
});

// ---- pause, timer -----------------------------------------------------------------------------------------------------

describe('Recorder: pause, resume and the timer', () => {
  it('counts only the time spent recording', async () => {
    await r.rec.start('camera');
    r.clock.t += 5000;
    expect(r.rec.elapsedMs()).toBe(5000);
    expect(r.rec.pause()).toBe(true);
    expect((r.recorders[0] as FakeRecorder).state).toBe('paused');
    expect(r.rec.getSnapshot().state).toBe('paused');
    r.clock.t += 60_000; // the pause
    expect(r.rec.elapsedMs()).toBe(5000);
    expect(r.rec.resume()).toBe(true);
    expect((r.recorders[0] as FakeRecorder).state).toBe('recording');
    r.clock.t += 2000;
    expect(r.rec.elapsedMs()).toBe(7000);
    expect(r.states.map((s) => s.state)).toEqual(['recording', 'paused', 'recording']);
  });

  it('pause and resume are refused when they do not apply', async () => {
    expect(r.rec.pause()).toBe(false);
    expect(r.rec.resume()).toBe(false);
    await r.rec.start('camera');
    expect(r.rec.resume()).toBe(false);
    expect(r.rec.pause()).toBe(true);
    expect(r.rec.pause()).toBe(false);
  });

  it('keeps announcing the recording while paused (a paused recording still exists)', async () => {
    await r.rec.start('camera');
    r.rec.pause();
    expect(r.announces).toEqual([true]);
  });

  it('the duration given to the sink excludes the pauses, and the clock stops while the file is saved', async () => {
    await r.rec.start('camera');
    r.clock.t += 3000;
    r.rec.pause();
    r.clock.t += 10_000;
    r.rec.resume();
    r.clock.t += 4000;
    const sink = r.sinks[0] as FakeSink;
    let release: () => void = () => undefined;
    sink.gate = new Promise<void>((res) => {
      release = res;
    });
    const stopped = r.rec.stop();
    await flush();
    r.clock.t += 20_000; // the save is slow
    expect(r.rec.elapsedMs()).toBe(7000);
    expect(r.rec.getSnapshot().state).toBe('stopping');
    release();
    await stopped;
    expect(sink.finishedWith).toBe(7000);
    expect(r.rec.elapsedMs()).toBe(0);
  });

  it('a pause while the recording is stopping is ignored', async () => {
    await r.rec.start('camera');
    const stopped = r.rec.stop();
    expect(r.rec.pause()).toBe(false);
    await stopped;
  });
});

// ---- stop, save ------------------------------------------------------------------------------------------------------------

describe('Recorder: stop and save', () => {
  it('writes the chunks in order, ignores empty ones, finishes the file, then goes idle and withdraws the announcement', async () => {
    await r.rec.start('camera');
    const fr = r.recorders[0] as FakeRecorder;
    fr.chunk('a');
    fr.chunk('b');
    fr.ondataavailable?.({ data: new Blob([]) });
    fr.chunk('c');
    const outcome = await r.rec.stop();
    const sink = r.sinks[0] as FakeSink;
    expect(sink.writes).toEqual(['a', 'b', 'c', 'last']); // the final chunk comes with the stop
    expect(sink.finishedWith).toBe(0);
    expect(outcome).toEqual({ saved: { mode: 'disk', fileName: 'f.webm', bytes: 7, durationFixed: true }, reason: 'user', error: null });
    expect(r.rec.getSnapshot()).toEqual({ state: 'idle', source: null, mode: null, mime: null });
    expect(r.states.map((s) => s.state)).toEqual(['recording', 'stopping', 'idle']);
    expect(r.announces).toEqual([true, false]);
    expect(r.notices.map((n) => n.code)).toEqual(['recording.saved']);
  });

  it('the exit waits for the save: stop() resolves only when the sink has finished', async () => {
    await r.rec.start('camera');
    const sink = r.sinks[0] as FakeSink;
    let release: () => void = () => undefined;
    sink.gate = new Promise<void>((res) => {
      release = res;
    });
    let done = false;
    const stopped = r.rec.stop().then(() => {
      done = true;
    });
    await flush();
    expect(done).toBe(false);
    expect(r.rec.getSnapshot().state).toBe('stopping');
    release();
    await stopped;
    expect(done).toBe(true);
    expect(r.rec.getSnapshot().state).toBe('idle');
  });

  it('releases what the recording created, but not the camera or the microphone of the call', async () => {
    await r.rec.start('camera');
    await r.rec.stop();
    expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
    expect(r.cam.readyState).toBe('live');
    expect(r.mic.readyState).toBe('live');
    expect(r.cam.listenerCount()).toBe(0); // the ended listener is removed
  });

  it('stop is idempotent while it runs and a no-op when idle', async () => {
    expect(await r.rec.stop()).toBeNull();
    await r.rec.start('camera');
    const a = r.rec.stop();
    const b = r.rec.stop();
    expect(await a).toBe(await b);
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.announces).toEqual([true, false]);
  });

  it('can record again after a stop (a fresh recorder, sink and mixer)', async () => {
    await r.rec.start('camera');
    await r.rec.stop();
    expect((await r.rec.start('camera')).ok).toBe(true);
    expect(r.recorders).toHaveLength(2);
    expect(r.mixers).toHaveLength(2);
    await r.rec.stop();
  });

  it('a recorder that never reports stop does not hold the exit forever', async () => {
    vi.useFakeTimers();
    await r.rec.start('camera');
    (r.recorders[0] as FakeRecorder).silentStop = true;
    let done = false;
    void r.rec.stop().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).toBe(true);
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
  });

  it('a file that cannot be saved is reported and the sink is dropped', async () => {
    await r.rec.start('camera');
    (r.sinks[0] as FakeSink).finishError = new Error('disk');
    const outcome = await r.rec.stop();
    expect(outcome).toMatchObject({ saved: null, error: 'save' });
    expect((r.sinks[0] as FakeSink).aborted).toBe(true);
    expect(r.notices.map((n) => n.code)).toEqual(['recording.save_failed']);
    expect(r.rec.getSnapshot().state).toBe('idle');
    expect(r.announces).toEqual([true, false]);
  });
});

// ---- storage errors ----------------------------------------------------------------------------------------------------------

describe('Recorder: quota and write errors', () => {
  it('QuotaExceededError on a chunk: stops, commits what was written, tells the user, back to idle', async () => {
    await r.rec.start('camera');
    const fr = r.recorders[0] as FakeRecorder;
    const sink = r.sinks[0] as FakeSink;
    fr.chunk('ok');
    await flush();
    sink.writeError = domError('QuotaExceededError');
    fr.chunk('too much');
    fr.chunk('more'); // chunks arriving after the failure are not written
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(sink.writes).toEqual(['ok']);
    expect(sink.finishedWith).not.toBeNull(); // the part already written is kept
    expect(r.notices.map((n) => n.code)).toEqual(['recording.quota']);
    expect(r.notices[0]?.level).toBe('error');
    expect((r.mixers[0] as FakeMixer).disposed).toBe(true);
    expect(r.announces).toEqual([true, false]);
  });

  it('a quota message without the right name is recognised too', async () => {
    await r.rec.start('camera');
    (r.sinks[0] as FakeSink).writeError = new Error('There is no space left on the device (quota)');
    (r.recorders[0] as FakeRecorder).chunk('x');
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.quota']);
  });

  it('another write error is reported as a write failure', async () => {
    await r.rec.start('camera');
    (r.sinks[0] as FakeSink).writeError = domError('NotAllowedError');
    (r.recorders[0] as FakeRecorder).chunk('x');
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.write_failed']);
  });

  it('quota and then a commit that fails too: the user is told the file was not saved', async () => {
    await r.rec.start('camera');
    const sink = r.sinks[0] as FakeSink;
    sink.writeError = domError('QuotaExceededError');
    sink.finishError = domError('QuotaExceededError');
    (r.recorders[0] as FakeRecorder).chunk('x');
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.save_failed']);
    expect(sink.aborted).toBe(true);
  });

  it('a MediaRecorder error stops and saves what there is', async () => {
    await r.rec.start('camera');
    (r.recorders[0] as FakeRecorder).onerror?.(new Event('error'));
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.notices.map((n) => n.code)).toEqual(['recording.recorder_failed']);
  });
});

// ---- the source goes away -------------------------------------------------------------------------------------------------------

describe('Recorder: the recorded video ends or changes', () => {
  it('the browser "stop sharing" bar ends a screen recording gracefully (saved, tracks stopped)', async () => {
    const screen = new FakeTrack('video', 'screen');
    r.displayHandler = () => new FakeStream([screen]);
    await r.rec.start('screen');
    screen.end();
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.notices.map((n) => n.code)).toEqual(['recording.source_ended']);
    expect(screen.listenerCount()).toBe(0);
  });

  it('turning the camera off during a camera recording stops it (never a frozen picture), without stopping the camera', async () => {
    await r.rec.start('camera');
    r.rec.setLocalTrack('cam', null);
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.source_ended']);
    expect(r.cam.readyState).toBe('live');
  });

  it('a different camera track (device switch, background effect) stops it and says why; the same track does not', async () => {
    await r.rec.start('camera');
    r.rec.setLocalTrack('cam', r.cam.asTrack());
    expect(r.rec.getSnapshot().state).toBe('recording');
    r.rec.setLocalTrack('cam', new FakeTrack('video', 'other').asTrack());
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.notices.map((n) => n.code)).toEqual(['recording.source_changed']);
  });

  it('a camera change does not touch a screen recording', async () => {
    await r.rec.start('screen');
    r.rec.setLocalTrack('cam', null);
    r.rec.setLocalTrack('cam', new FakeTrack('video', 'other').asTrack());
    expect(r.rec.getSnapshot().state).toBe('recording');
    await r.rec.stop();
  });

  it('the browser stopping the MediaRecorder by itself saves the file', async () => {
    await r.rec.start('camera');
    (r.recorders[0] as FakeRecorder).browserStop();
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.notices.map((n) => n.code)).toEqual(['recording.source_ended']);
  });
});

// ---- the room -------------------------------------------------------------------------------------------------------------------

describe('Recorder: room events', () => {
  it('a new join (resume, breakout move) announces the recording again', async () => {
    await r.rec.start('camera');
    r.bus.emit('room.joined', { payload: {} } as unknown as CoreEvents['room.joined']);
    expect(r.announces).toEqual([true, true]);
  });

  it('leaving the room stops the recording and saves it', async () => {
    await r.rec.start('camera');
    r.bus.emit('room.exit', { reason: 'user' });
    await vi.waitFor(() => {
      expect(r.rec.getSnapshot().state).toBe('idle');
    });
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.announces).toEqual([true, false]);
  });

  it('dispose waits for the save, removes the listeners and refuses new recordings', async () => {
    await r.rec.start('camera');
    await r.rec.dispose();
    expect(r.sinks[0]?.finishedWith).not.toBeNull();
    expect(r.bus.listenerCount('peer.stream')).toBe(0);
    expect(await r.rec.start('camera')).toEqual({ ok: false, code: 'busy' });
  });

  it('subscribers are told about every change and can unsubscribe', async () => {
    const seen: string[] = [];
    const off = r.rec.subscribe(() => seen.push(r.rec.getSnapshot().state));
    await r.rec.start('camera');
    r.rec.pause();
    off();
    await r.rec.stop();
    expect(seen).toEqual(['recording', 'paused']);
  });

  it('the snapshot keeps its identity between changes (useSyncExternalStore)', async () => {
    const a = r.rec.getSnapshot();
    expect(r.rec.getSnapshot()).toBe(a);
    await r.rec.start('camera');
    const b = r.rec.getSnapshot();
    expect(b).not.toBe(a);
    expect(r.rec.getSnapshot()).toBe(b);
    await r.rec.stop();
  });
});

// ---- the wording of every notice -----------------------------------------------------------------------------------------------

describe('Recorder: every notice has its localised text', () => {
  const toasts = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../../../public/lang/en/toasts.json'), 'utf8')) as Record<string, string>;
  const settled = (rg: Rig) =>
    vi.waitFor(() => {
      expect(rg.rec.getSnapshot().state).toBe('idle');
    });

  const scenarios: [string, (rg: Rig) => Promise<void>, Parameters<typeof rig>[0]?][] = [
    ['unsupported', async (rg) => { await rg.rec.start('camera'); }, { supported: false }],
    ['no_source', async (rg) => { rg.rec.setLocalTrack('cam', null); await rg.rec.start('camera'); }],
    ['activation', async (rg) => { rg.active.isActive = false; await rg.rec.start('screen'); }],
    ['screen_denied', async (rg) => { rg.displayHandler = () => domError('NotAllowedError'); await rg.rec.start('screen'); }],
    ['screen_failed', async (rg) => { rg.displayHandler = () => domError('NotReadableError'); await rg.rec.start('screen'); }],
    ['start_failed', async (rg) => { rg.openSink = () => Promise.reject(new Error('x')); await rg.rec.start('camera'); }],
    ['saved', async (rg) => { await rg.rec.start('camera'); await rg.rec.stop(); }],
    ['quota', async (rg) => { await rg.rec.start('camera'); (rg.sinks[0] as FakeSink).writeError = domError('QuotaExceededError'); (rg.recorders[0] as FakeRecorder).chunk(); await settled(rg); }],
    ['write_failed', async (rg) => { await rg.rec.start('camera'); (rg.sinks[0] as FakeSink).writeError = new Error('io'); (rg.recorders[0] as FakeRecorder).chunk(); await settled(rg); }],
    ['save_failed', async (rg) => { await rg.rec.start('camera'); (rg.sinks[0] as FakeSink).finishError = new Error('io'); await rg.rec.stop(); }],
    ['recorder_failed', async (rg) => { await rg.rec.start('camera'); (rg.recorders[0] as FakeRecorder).onerror?.(new Event('error')); await settled(rg); }],
    ['source_ended', async (rg) => { await rg.rec.start('camera'); rg.rec.setLocalTrack('cam', null); await settled(rg); }],
    ['camera_changed', async (rg) => { rg.openSink = () => { rg.rec.setLocalTrack('cam', new FakeTrack('video', 'o').asTrack()); const k = new FakeSink(); rg.sinks.push(k); return Promise.resolve(k); }; await rg.rec.start('camera'); }],
    ['source_changed', async (rg) => { await rg.rec.start('camera'); rg.rec.setLocalTrack('cam', new FakeTrack('video', 'o').asTrack()); await settled(rg); }],
  ];

  it.each(scenarios)('%s: the engine message is the English text of notice.recording.%s', async (code, run, options) => {
    const rg = rig(options);
    await run(rg);
    const emitted = rg.notices.filter((n) => n.code === `recording.${code}`);
    expect(emitted.length).toBeGreaterThan(0);
    for (const n of emitted) expect(toasts[`notice.${n.code}`]).toBe(n.message);
  });
});
