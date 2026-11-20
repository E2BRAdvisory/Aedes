import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventBus, type CoreEvents } from '../core/events/EventBus';
import { FakeMixer, FakeRecorder, FakeSink } from '../core/media/recorder/testing/recorderFakes';
import { FakeStream, FakeTrack } from '../core/media/testing/fakes';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { peerInfo } from '../store/testing';
import { buildRecording, formatRecordingTime, getRecording, setRecording, type RecordingApi, type RecordingHandle } from './services';

interface Harness {
  bus: EventBus;
  handle: RecordingHandle;
  sent: { type: string; payload: unknown }[];
  requests: { type: string; payload: unknown }[];
  recorders: FakeRecorder[];
  mixers: FakeMixer[];
  sinks: FakeSink[];
  notices: CoreEvents['media.notice'][];
  cam: FakeTrack;
  api: RecordingApi;
  requestResult: () => Promise<unknown>;
}

function setup(role: 'host' | 'presenter' | 'guest' = 'guest', recordingFeature = true, realSink = false): Harness {
  roomStore.setState({ role, selfPeerId: 'me', serverInfo: { features: { recording: recordingFeature } } as never });
  const bus = new EventBus();
  const h = {
    bus,
    sent: [] as Harness['sent'],
    requests: [] as Harness['requests'],
    recorders: [] as FakeRecorder[],
    mixers: [] as FakeMixer[],
    sinks: [] as FakeSink[],
    notices: [] as CoreEvents['media.notice'][],
    cam: new FakeTrack('video', 'cam'),
    requestResult: (): Promise<unknown> => Promise.resolve({ kind: 'ack' }),
  } as unknown as Harness;
  bus.on('media.notice', (n) => h.notices.push(n));
  h.handle = buildRecording({
    bus,
    client: {
      send: (type: string, payload: unknown) => {
        h.sent.push({ type, payload });
        return true;
      },
      request: ((type: string, payload: unknown) => {
        h.requests.push({ type, payload });
        return h.requestResult();
      }) as never,
    },
    options: {
      supported: true,
      userActivation: { isActive: true },
      createMediaRecorder: (stream, o) => {
        const r = new FakeRecorder(stream, o);
        h.recorders.push(r);
        return r;
      },
      isTypeSupported: () => true,
      createMixer: () => {
        const m = new FakeMixer();
        h.mixers.push(m);
        return m;
      },
      createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
      ...(realSink
        ? {}
        : {
            openSink: () => {
              const s = new FakeSink();
              h.sinks.push(s);
              return Promise.resolve(s);
            },
          }),
    },
  });
  h.api = h.handle.api;
  h.api.onLocalTrack('cam', h.cam.asTrack());
  h.api.onLocalTrack('mic', new FakeTrack('audio', 'mic').asTrack());
  return h;
}

let h: Harness;
beforeEach(() => {
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
});
afterEach(async () => {
  await h.handle.dispose();
  setRecording(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  roomStore.setState({ serverInfo: null, selfPeerId: null });
});

describe('the recording facade before it is wired', () => {
  it('is inert: nothing is available and every command is a harmless no-op', async () => {
    h = setup();
    setRecording(null);
    const api = getRecording();
    expect(api.support()).toEqual({ available: false, screen: false });
    expect(api.getSnapshot().state).toBe('idle');
    expect(await api.start('camera')).toEqual({ ok: false, code: 'unsupported' });
    expect(api.pause()).toBe(false);
    expect(await api.stop()).toBeNull();
    await expect(api.finishForExit()).resolves.toBeUndefined();
    await expect(api.toggle()).resolves.toBeUndefined();
    expect(api.elapsedMs()).toBe(0);
  });

  it('setRecording returns the previous facade and restores the inert one with null', () => {
    h = setup();
    const inert = getRecording();
    expect(setRecording(h.api)).toBe(inert);
    expect(getRecording()).toBe(h.api);
    expect(setRecording(null)).toBe(h.api);
    expect(getRecording()).toBe(inert);
  });

  it('formats the clock', () => {
    h = setup();
    expect(formatRecordingTime(3_723_000)).toBe('1:02:03');
  });
});

describe('announcing the recording', () => {
  it('a guest sends peer.status{rec} only: no room notice (only a presenter may send it)', async () => {
    h = setup('guest');
    await h.api.start('camera');
    expect(h.sent).toEqual([{ type: 'peer.status', payload: { media: { rec: true } } }]);
    expect(h.requests).toEqual([]);
    await h.api.stop();
    expect(h.sent.map((s) => s.payload)).toEqual([{ media: { rec: true } }, { media: { rec: false } }]);
    expect(h.requests).toEqual([]);
  });

  it.each(['host', 'presenter'] as const)('a %s also sets and withdraws the room-wide notice', async (role) => {
    h = setup(role);
    await h.api.start('camera');
    expect(h.requests).toEqual([{ type: 'moderation.recording_notice', payload: { active: true } }]);
    await h.api.stop();
    expect(h.requests.map((r) => r.payload)).toEqual([{ active: true }, { active: false }]);
  });

  it('the notice stays up while another presenter-level participant is still recording', async () => {
    for (const other of ['presenter', 'host'] as const) {
      h = setup('presenter');
      peersStore.getState().setPeers(peerInfo('me'), [peerInfo('other', { role: other, media: { ...peerInfo('x').media, rec: true } })]);
      await h.api.start('camera');
      await h.api.stop();
      expect(h.requests.map((r) => r.payload)).toEqual([{ active: true }]); // no `active:false`: they can still withdraw it
      expect(h.sent.at(-1)?.payload).toEqual({ media: { rec: false } }); // our own flag is withdrawn regardless
      await h.handle.dispose();
    }
  });

  it('a recording guest does not keep the notice up: a guest can never withdraw it, so it would stay for good', async () => {
    h = setup('presenter');
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('guest', { role: 'guest', media: { ...peerInfo('x').media, rec: true } })]);
    await h.api.start('camera');
    await h.api.stop();
    expect(h.requests.map((r) => r.payload)).toEqual([{ active: true }, { active: false }]);
  });

  it('a presenter that is not recording does not keep it up either', async () => {
    h = setup('host');
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('p', { role: 'presenter' })]);
    await h.api.start('camera');
    await h.api.stop();
    expect(h.requests.map((r) => r.payload)).toEqual([{ active: true }, { active: false }]);
  });

  it('a notice request that fails never breaks the recording', async () => {
    h = setup('host');
    h.requestResult = () => Promise.reject(new Error('rate.limited'));
    expect((await h.api.start('camera')).ok).toBe(true);
    await Promise.resolve();
    expect((await h.api.stop())?.saved).not.toBeNull();
  });

  it('a new join (resume, breakout move) says it again', async () => {
    h = setup('presenter');
    await h.api.start('camera');
    h.bus.emit('room.joined', { payload: {} } as unknown as CoreEvents['room.joined']);
    expect(h.sent.filter((s) => (s.payload as { media: { rec: boolean } }).media.rec)).toHaveLength(2);
    expect(h.requests).toHaveLength(2);
  });
});

describe('the download of a recording', () => {
  it('keeps the object URL for 60 s, long enough for a big file to be written by the browser', async () => {
    h = setup('guest', true, true);
    const revoked: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rec');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => {
      revoked.push(u);
    });
    await h.api.start('camera');
    (h.recorders[0] as FakeRecorder).chunk('data');
    vi.useFakeTimers();
    const outcome = await h.api.stop();
    expect(outcome?.saved?.mode).toBe('download');
    vi.advanceTimersByTime(59_999);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(revoked).toEqual(['blob:rec']);
  });
});

describe('policy and wiring', () => {
  it('a room with recording turned off refuses to start and says so', async () => {
    h = setup('host', false);
    expect(await h.api.start('camera')).toEqual({ ok: false, code: 'unsupported' });
    expect(h.recorders).toHaveLength(0);
    expect(h.sent).toEqual([]);
    expect(h.notices.map((n) => n.code)).toEqual(['recording.disabled']);
    expect(h.api.support().available).toBe(false);
  });

  it('support reflects MediaRecorder, the server flag and getDisplayMedia', () => {
    h = setup();
    expect(h.api.support()).toEqual({ available: true, screen: false }); // happy-dom has no getDisplayMedia
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', mediaDevices: { getDisplayMedia: () => Promise.reject(new Error('no')) } });
    const other = setup();
    expect(other.api.support()).toEqual({ available: true, screen: true });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile', mediaDevices: { getDisplayMedia: () => Promise.reject(new Error('no')) } });
    const phone = setup();
    expect(phone.api.support()).toEqual({ available: true, screen: false }); // a phone can only record the camera
  });

  it('the remote audio of the mix is taken from the peers present at the start', async () => {
    h = setup();
    const stream = new FakeStream([new FakeTrack('audio', 'p')]).asStream();
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('p')]);
    peersStore.getState().setPeerStream('p', 'mic', stream);
    await h.api.start('camera');
    expect((h.mixers[0] as FakeMixer).keys.has('remote:p:mic')).toBe(true);
  });

  it('onLocalTrack feeds the camera and the microphone, and ignores the screen roles', async () => {
    h = setup();
    await h.api.start('camera');
    h.api.onLocalTrack('screen', new FakeTrack('video', 's').asTrack());
    h.api.onLocalTrack('screen-audio', new FakeTrack('audio', 's').asTrack());
    expect(h.api.getSnapshot().state).toBe('recording');
    h.api.onLocalTrack('cam', null);
    await vi.waitFor(() => {
      expect(h.api.getSnapshot().state).toBe('idle');
    });
  });

  it('toggle starts the camera when there is no screen, and stops when recording', async () => {
    h = setup();
    await h.api.toggle();
    expect(h.api.getSnapshot()).toMatchObject({ state: 'recording', source: 'camera' });
    await h.api.toggle();
    expect(h.api.getSnapshot().state).toBe('idle');
  });
});

describe('closing the tab and leaving the room', () => {
  it('guards the tab against being closed while a recording runs, and lets go afterwards', async () => {
    h = setup();
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    await h.api.start('camera');
    const guard = add.mock.calls.find(([type]) => type === 'beforeunload')?.[1];
    expect(guard).toBeTypeOf('function');
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    h.api.pause();
    expect(add.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(1); // not added twice
    await h.api.stop();
    expect(remove.mock.calls.some(([type, fn]) => type === 'beforeunload' && fn === guard)).toBe(true);
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it('finishForExit waits for the file to be saved', async () => {
    h = setup();
    await h.api.start('camera');
    const sink = h.sinks[0] as FakeSink;
    let release: () => void = () => undefined;
    sink.gate = new Promise<void>((res) => {
      release = res;
    });
    let done = false;
    const exit = h.api.finishForExit().then(() => {
      done = true;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(done).toBe(false);
    release();
    await exit;
    expect(sink.finishedWith).not.toBeNull();
    expect(h.api.getSnapshot().state).toBe('idle');
  });

  it('finishForExit gives up after the timeout when the save hangs (the exit is never held forever)', async () => {
    h = setup();
    await h.api.start('camera');
    let unstick: () => void = () => undefined;
    (h.sinks[0] as FakeSink).gate = new Promise<void>((res) => {
      unstick = res;
    });
    vi.useFakeTimers();
    let done = false;
    void h.api.finishForExit(2000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    unstick(); // the save finally completes; the cleanup of the test can proceed
  });

  it('finishForExit with nothing recording returns at once and leaves no timer behind', async () => {
    h = setup();
    vi.useFakeTimers();
    await h.api.finishForExit(5000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose stops and saves the recording, releases the guard, and is idempotent', async () => {
    h = setup();
    await h.api.start('camera');
    const first = h.handle.dispose();
    expect(h.handle.dispose()).toBe(first);
    await first;
    expect(h.sinks[0]?.finishedWith).not.toBeNull();
    expect(h.api.getSnapshot().state).toBe('idle');
    expect(h.bus.listenerCount('peer.stream')).toBe(0);
    expect(await h.api.start('camera')).toEqual({ ok: false, code: 'busy' });
  });
});
