/* eslint-disable @typescript-eslint/no-restricted-imports -- test support: it wires the core fakes into the runtime on purpose, like the tests of src/app (which the layer rule exempts) */
// Test support of the room runtime: the real signaling client, mesh and local media over fakes at the edges (server, PeerConnection, getUserMedia).
import { vi } from 'vitest';

import { FakeAudioContext, FakeMediaDevices, info } from '../core/media/testing/fakes';
import { FakeBroadcastHub, FakePageEnv, FakeStorage, MockSignalingBus, OTHER_PEER, roomJoinedPayload, type MockSocket } from '../core/signaling/testing/MockSignalingBus';
import { FakePcFactory, fakeCreateStream } from '../core/webrtc/testing/FakePeerConnection';
import { FakeMixer, FakeRecorder, FakeSink } from '../core/media/recorder/testing/recorderFakes';
import { FakeStream, type FakeTrack } from '../core/media/testing/fakes';
import { createRoomRuntime, type RoomRuntime, type RoomRuntimeEnv } from './services';

export const ROOM = 'room-1';
export const UUID = '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f';
export const TS = 1_794_825_600_000;

export const otherPeer = (id = OTHER_PEER): Record<string, unknown> => ({
  peerId: id,
  displayName: 'Bo',
  role: 'guest',
  media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false },
  joinedAt: TS,
  connection: 'online',
  authenticated: false,
  nameVerified: false,
});

export interface Rig {
  mock: MockSignalingBus;
  pcs: FakePcFactory;
  devices: FakeMediaDevices;
  /** The fake `MediaRecorder`s and sinks of the recording engine (`sink.gate` holds the file being saved). */
  recorders: FakeRecorder[];
  sinks: FakeSink[];
  runtime: RoomRuntime;
  /** The environment the runtime was built with (a test that installs its own runtime reuses it). */
  env: RoomRuntimeEnv;
  baseline: number;
  join(password?: string): Promise<unknown>;
  /** Frames of a type written by the client, over every socket. */
  frames(type: string): { payload: Record<string, unknown>; roomId?: string }[];
}

export function bootRig(peers: Record<string, unknown>[] = [otherPeer()], extra: Partial<RoomRuntimeEnv> = {}): Rig {
  const mock = new MockSignalingBus();
  const pcs = new FakePcFactory();
  const devices = new FakeMediaDevices();
  devices.devices = [info('audioinput', 'mic1'), info('videoinput', 'cam1')];
  devices.trackDeviceId = (c) => (c.audio !== undefined ? 'mic1' : 'cam1'); // the acquired track is on a device the list knows
  const joinFrames: string[] = [];
  const recorders: FakeRecorder[] = [];
  const sinks: FakeSink[] = [];
  // the server answers `room.leave` like the real one (the exit waits for it, at most a second)
  const origin = mock.onClientFrame.bind(mock);
  mock.onClientFrame = (socket, frame) => {
    if (frame.type === 'room.leave' && mock.onFrame?.(socket, frame) !== true) {
      mock.ack(socket, frame.id, true);
      return;
    }
    origin(socket, frame);
  };
  mock.welcomeOver = { features: { lobby: true, breakout: true, fileTransfer: { enabled: true, maxBytes: 1 << 30 }, recording: true } };
  mock.onFrame = (socket: MockSocket, frame) => {
    if (frame.type === 'room.join') {
      joinFrames.push(frame.id);
      mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    return false;
  };
  const env: RoomRuntimeEnv = {
    signaling: {
      ...mock.options(),
      baseUrl: mock.baseUrl,
      storage: new FakeStorage(),
      pageEnv: new FakePageEnv(),
      createBroadcastChannel: new FakeBroadcastHub().factory,
      random: () => 0,
      logger: { debug: () => undefined, warn: () => undefined, error: () => undefined },
    },
    mesh: { createPeerConnection: pcs.create, createStream: fakeCreateStream, statsIntervalMs: 0 },
    mediaDevices: devices.asDevices(),
    localMedia: {
      createAudioContext: () => new FakeAudioContext().asContext(),
    },
    effects: false,
    noise: false,
    clientUuid: UUID,
    recording: {
      supported: true,
      userActivation: { isActive: true },
      createMediaRecorder: (stream, o) => {
        const r = new FakeRecorder(stream, o);
        recorders.push(r);
        return r;
      },
      isTypeSupported: () => true,
      createMixer: () => new FakeMixer(),
      createStream: (tracks) => new FakeStream(tracks as unknown as FakeTrack[]).asStream(),
      openSink: () => {
        const sink = new FakeSink();
        sinks.push(sink);
        return Promise.resolve(sink);
      },
    },
    ...extra,
  };
  const runtime = createRoomRuntime(env);
  const made: Rig = {
    mock,
    pcs,
    devices,
    recorders,
    sinks,
    runtime,
    env,
    baseline: runtime.bus.listenerCount(),
    join: async (password) => {
      const pending = runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, password, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(50);
      return pending;
    },
    frames: (type) => mock.sockets.flatMap((s) => s.framesOf(type)),
  };
  return made;
}

export const settle = async (ms = 50): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
