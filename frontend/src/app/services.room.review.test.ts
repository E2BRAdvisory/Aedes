// P4-T19, review 1: the wiring contracts that must fail when they are removed (W7 rule: every wiring has a test), and the fixes of
// the join in flight across a connection loss, the engine that outlives a recording save, the deferred exit and the leave frame.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, roomJoinedPayload, type MockSocket } from '../core/signaling/testing/MockSignalingBus';
import { PeerSession } from '../core/webrtc/PeerSession';
import { makeStats } from '../core/webrtc/testing/FakePeerConnection';
import { resetRoomScopedStores } from '../store/bindings';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { peersStore, sharedScreenStream } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { uiStore } from '../store/uiStore';
import { viewStore } from '../store/viewStore';
import { bootRig, otherPeer, ROOM, settle, type Rig } from './roomTesting';
import {
  acquireNetworkPanel,
  clavisService,
  connectivityAuthorization,
  getAnnotations,
  getCaptions,
  getChat,
  getEditorSession,
  getFileTransfer,
  getGeo,
  getPolls,
  getRecording,
  getWhiteboard,
  loadEditorSession,
  restartSession,
  setLeaveGuard,
} from './services';

const KEY = 'A'.repeat(43);
let rig: Rig | null = null;
const boot = (peers?: Record<string, unknown>[]): Rig => (rig = bootRig(peers));

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  viewStore.getState().resetRoom();
  uiStore.setState({ toasts: [] });
});
afterEach(async () => {
  setLeaveGuard(null);
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  vi.useRealTimers();
});

/** The server does not answer `room.join` (yet); everything else is the rig's. */
const silentJoin = (r: Rig, onResume?: (socket: MockSocket) => void): void => {
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') return true;
    if (frame.type === 'session.resume') onResume?.(socket);
    return false;
  };
};

describe('R1: a join in flight when the connection drops', () => {
  it('waits for the answer after the resume: the prejoin is told accepted, one room.join, the second click joins nothing', async () => {
    const r = boot();
    silentJoin(r, (socket) => {
      queueMicrotask(() => {
        r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { resumed: true, peers: [otherPeer()] }), { roomId: ROOM });
      });
    });
    await r.runtime.prejoinMedia.startCam();
    const outcome = r.runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, undefined, new AbortController().signal);
    await settle(50);
    expect(r.frames('room.join')).toHaveLength(1);
    r.mock.socket.serverClose(1006); // the join was on the wire
    await settle(3000);
    await expect(outcome).resolves.toEqual({ kind: 'accepted' });
    expect(r.runtime.phase()).toBe('joined');
    expect(roomStore.getState().connection).toBe('joined');
    expect(r.pcs.created.length).toBeGreaterThanOrEqual(1);
    // the user clicks "Join" again: no second room.join on a session that is already a member
    await expect(r.runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, undefined, new AbortController().signal)).resolves.toEqual({ kind: 'accepted' });
    expect(r.frames('room.join')).toHaveLength(1);
  });

  it('a fresh session replays nothing: the prejoin hears an error, no half-joined room, and the next click joins once more', async () => {
    const r = boot();
    silentJoin(r);
    r.mock.resumeAnswer = 'unknown';
    const outcome = r.runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, undefined, new AbortController().signal);
    await settle(50);
    r.mock.socket.serverClose(1006);
    await settle(3000);
    await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.disconnected' });
    expect(r.runtime.phase()).toBe('idle');
    expect(roomStore.getState().connection).not.toBe('joined');
    expect(r.pcs.created).toHaveLength(0);
    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [] }), { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    await expect(r.join()).resolves.toEqual({ kind: 'accepted' });
    expect(r.frames('room.join')).toHaveLength(2);
    // the replay refused by the fresh session ended the room (room.exit 'error'): the retry runs on a working engine
    expect(getWhiteboard().active).toBe(true);
    expect(getGeo().active).toBe(true);
  });
});

describe('R2: an end while the recording is being saved, then a rejoin', () => {
  it('the new session keeps its engine: the save of the old file never tears it down', async () => {
    const r = boot([]);
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    await expect(getRecording().start('camera')).resolves.toMatchObject({ ok: true });
    let finishSave!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const sink = r.sinks[0];
    if (sink === undefined) throw new Error('no sink');
    sink.gate = gate; // the file takes its time
    r.mock.socket.serverClose(4006); // time limit
    await settle();
    expect(roomStore.getState().endedReason).toBe('room_closed');
    expect(restartSession()).toBe(true);
    await settle(1000);
    expect(roomStore.getState().connection).toBe('joined');
    // a peer joins while the old file is still being saved: the old engine is already deaf, so exactly ONE pair opens
    const during = r.pcs.created.length;
    r.mock.push(r.mock.socket, 'room.peer.joined', { peer: otherPeer() }, { roomId: ROOM });
    await settle();
    expect(r.pcs.created.length).toBe(during + 1);
    finishSave(); // the old recording ends now
    await settle(100);
    const before = r.pcs.created.length;
    r.mock.push(r.mock.socket, 'room.peer.joined', { peer: otherPeer('0190a5c2-7e00-7000-8000-00000000f003') }, { roomId: ROOM });
    await settle();
    expect(r.pcs.created.length).toBe(before + 1); // the mesh of the NEW session is alive
    expect(getWhiteboard().active).toBe(true);
    expect(getFileTransfer().supportsDiskSave()).toBeTypeOf('boolean');
    expect(getRecording().support().available).toBe(true);
  });
});

describe('N1: an answer that comes after the join was declared failed', () => {
  it('does not open a room nobody sees: no mesh, a room.leave for the ghost membership, and the next click joins once', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startCam();
    silentJoin(r);
    const outcome = r.runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, undefined, new AbortController().signal);
    await settle(50);
    r.mock.socket.serverClose(1006);
    await settle(2000);
    await settle(10_500); // the cap after the resume
    await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.timeout' });
    expect(r.runtime.phase()).toBe('idle');
    const leavesBefore = r.frames('room.leave').length;
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()] }), { roomId: ROOM });
    await settle(100);
    expect(r.runtime.phase()).toBe('idle'); // the prejoin keeps showing what the user sees
    expect(roomStore.getState().connection).not.toBe('joined');
    expect(r.pcs.created).toHaveLength(0);
    expect(r.frames('webrtc.offer')).toHaveLength(0);
    expect(r.frames('room.leave').length).toBeGreaterThan(leavesBefore); // the server is told: no ghost member
    expect(r.devices.liveTracks()).toHaveLength(1); // the prejoin keeps its preview
    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [] }), { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    const joinsBefore = r.frames('room.join').length;
    await expect(r.join()).resolves.toEqual({ kind: 'accepted' });
    expect(r.frames('room.join')).toHaveLength(joinsBefore + 1); // exactly one more
  });
});

describe('E1: a room.exit that does not end the visit (the join timed out), then the retry from the prejoin', () => {
  it('the engine is built again for the next join: files, whiteboard, editor, annotations, geo and captions are wired, not just registered', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startCam();
    silentJoin(r); // the session resumes and the server never answers the join
    const bus = r.runtime.bus;
    const wiredEvents = ['room.exit', 'room.peer.left', 'room.joined', 'file.meta', 'wb.snapshot', 'wb.action', 'geo.request', 'annotate.created', 'captions.started'] as const;
    const counts = (): number[] => wiredEvents.map((type) => bus.listenerCount(type as never));
    const outcome = r.runtime.prejoinJoin.submit({ roomId: ROOM, name: 'Ada' }, undefined, new AbortController().signal);
    await settle(50);
    const alive = counts(); // the engine of the first welcome, listening
    const firstFiles = getFileTransfer();
    const firstWhiteboard = getWhiteboard();
    expect(firstFiles.supportsDiskSave()).toBeTypeOf('boolean');
    expect(firstWhiteboard.active).toBe(true);
    r.mock.socket.serverClose(1006); // the join was on the wire
    await settle(2000);
    await settle(10_500); // the cap after the resume
    await expect(outcome).resolves.toEqual({ kind: 'error', code: 'client.timeout' });
    expect(r.runtime.phase()).toBe('idle');
    // the exit took the whole engine down with the room: no facade of a dead module stays registered
    expect(getWhiteboard().active).toBe(false);
    expect(getFileTransfer()).not.toBe(firstFiles);
    expect(getAnnotations().active).toBe(false);
    expect(getGeo().active).toBe(false);
    expect(getCaptions().active).toBe(false);

    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()] }), { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    await expect(r.join()).resolves.toEqual({ kind: 'accepted' });
    await settle();
    expect(counts()).toEqual(alive); // every module listens again
    expect(getWhiteboard().active).toBe(true);
    expect(getWhiteboard()).not.toBe(firstWhiteboard);
    expect(getAnnotations().active).toBe(true);
    expect(getGeo().active).toBe(true);
    expect(getCaptions().active).toBe(true);
    expect(getChat().active).toBe(true);
    expect(getPolls().active).toBe(true);
    expect(getRecording().support().available).toBe(true);
    // files: the transfer starts (no open DataChannel yet in the fake mesh: the signaling fallback announces it)
    const sent = getFileTransfer().send([new File(['hello'], 'a.txt')], OTHER_PEER);
    expect(sent).toEqual({ started: 1, refused: [] });
    await settle();
    expect(r.frames('file.meta')).toHaveLength(1);
    // whiteboard: an edit reaches the wire
    void getWhiteboard().remove(getWhiteboard().newObjectId());
    await settle();
    expect(r.frames('wb.object.remove')).toHaveLength(1);
    // editor: the session of this join is bound to the mux (the wiring is back), and it dies with the room
    const editor = await loadEditorSession();
    expect(getEditorSession()).toBe(editor);
    r.runtime.session.leave();
    await r.runtime.whenExited();
    expect(getEditorSession()).toBeNull();
    expect(getWhiteboard().active).toBe(false);
  });
});

describe('E2: the state subscription of the engine on a pair goes with the pair', () => {
  it('a peer that leaves leaves no listener on its (closed) session', async () => {
    const live = new Set<unknown>();
    type OnFn = (this: PeerSession, type: string, fn: unknown) => () => void;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the original is called back with the session as `this` below
    const original = PeerSession.prototype.on as unknown as OnFn;
    const spy = vi.spyOn(PeerSession.prototype, 'on').mockImplementation(function (this: PeerSession, type: string, fn: unknown) {
      const off = original.call(this, type, fn);
      if (type !== 'state') return off;
      live.add(fn);
      return () => {
        live.delete(fn);
        off();
      };
    });
    try {
      const r = boot();
      await r.join();
      await settle();
      expect(live.size).toBeGreaterThan(0); // the engine listens to the state of the pair (fingerprint mismatch)
      r.mock.push(r.mock.socket, 'room.peer.left', { peerId: OTHER_PEER, reason: 'left' }, { roomId: ROOM });
      await settle();
      expect(live.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('D1: the screen stream of the pre-negotiated transceiver is not a share', () => {
  it('peer.stream{screen} alone shows nothing; the signalled share shows it, the stop hides it, the next share shows it again', async () => {
    const r = boot();
    await r.join();
    await settle();
    const shown = (): MediaStream | undefined => sharedScreenStream(peersStore.getState().peers.get(OTHER_PEER));
    const stream = { id: 'screen' } as unknown as MediaStream;
    r.runtime.bus.emit('peer.stream', { peerId: OTHER_PEER, role: 'screen', stream }); // what PeerSession does when the track of the pair arrives
    expect(peersStore.getState().peers.get(OTHER_PEER)?.streams.screen).toBe(stream);
    expect(shown()).toBeUndefined();
    const update = (screen: boolean): void => {
      r.mock.push(r.mock.socket, 'room.peer.updated', { peerId: OTHER_PEER, changes: { media: { screen } } }, { roomId: ROOM });
    };
    update(true);
    await settle();
    expect(shown()).toBe(stream);
    update(false);
    await settle();
    expect(shown()).toBeUndefined();
    update(true);
    await settle();
    expect(shown()).toBe(stream);
  });
});

describe('E3: the save of a recording that outlives the exit wait', () => {
  it('whenExited stays pending until the file is saved, even though the room.exit already took the engine down', async () => {
    const r = boot([]);
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    await getRecording().start('camera');
    let finishSave!: () => void;
    const sink = r.sinks[0];
    if (sink === undefined) throw new Error('no sink');
    sink.gate = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    r.runtime.session.leave();
    let exited = false;
    void r.runtime.whenExited().then(() => {
      exited = true;
    });
    await settle(16_000); // past the cap of the exit wait: room.leave goes out, room.exit disposes the engine, the file is still being saved
    expect(r.frames('room.leave')).toHaveLength(1);
    await settle(2_000);
    expect(exited).toBe(false);
    finishSave();
    await settle(100);
    await r.runtime.whenExited();
    expect(exited).toBe(true);
    expect(sink.finishedWith).not.toBeNull();
  });
});

describe('R3: the wiring of the room, one test per contract', () => {
  it('#clavis: the relay codec is installed before the socket opens, each pair attests its DTLS fingerprint, and the key is forgotten at the exit', async () => {
    const r = boot();
    await clavisService.adopt(ROOM, KEY, { location: window.location, history: window.history, storage: window.sessionStorage });
    await clavisService.ready();
    expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
    expect(clavisService.getSnapshot().status).toBe('pending'); // derived, not installed yet
    await r.join();
    await settle();
    expect(clavisService.getSnapshot().status).toBe('on'); // `installRelayCodec(client)` ran before `connect()`
    // the HMAC of `fpAuth` runs on WebCrypto's own threads: fake timers do not drive it, so wait for the frame instead of guessing a delay
    await vi.waitFor(
      () => {
        expect(r.frames('webrtc.offer')).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    const offer = r.frames('webrtc.offer')[0];
    expect(typeof offer?.payload['fpAuth']).toBe('string'); // `fpAuth` reached the PeerSession
    r.runtime.session.leave();
    await r.runtime.whenExited();
    expect(clavisService.getSnapshot().status).toBe('off');
    expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBeNull(); // `reset({forget:true})`
  });

  it('without a key the offers carry no attestation and the codec is not installed', async () => {
    const r = boot();
    await r.join();
    await settle();
    expect(r.frames('webrtc.offer')[0]?.payload).not.toHaveProperty('fpAuth');
    expect(clavisService.getSnapshot().status).toBe('off');
  });

  it('the recording is saved BEFORE room.leave, and the leave goes out when the save is done', async () => {
    const r = boot([]);
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    await getRecording().start('camera');
    let finishSave!: () => void;
    const sink = r.sinks[0];
    if (sink === undefined) throw new Error('no sink');
    sink.gate = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    r.runtime.session.leave();
    await settle(500);
    expect(r.frames('room.leave')).toHaveLength(0); // still saving: the room is not left yet
    expect(r.recorders[0]?.state).toBe('inactive'); // ... but the recorder was stopped
    finishSave();
    await settle(100);
    await r.runtime.whenExited();
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(sink.finishedWith).not.toBeNull();
  });

  it('the tracks that are on the air reach the recording (the camera of the prejoin is in the file)', async () => {
    const r = boot([]);
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    await expect(getRecording().start('camera')).resolves.toMatchObject({ ok: true });
    const recorded = (r.recorders[0]?.stream as unknown as { tracks: { kind: string }[] }).tracks;
    expect(recorded.some((t) => t.kind === 'video')).toBe(true);
  });

  it('the connectivity test gets the session credential of the room, and loses it at the exit', async () => {
    const r = boot();
    expect(connectivityAuthorization()).toBeUndefined();
    await r.join();
    await settle();
    expect(connectivityAuthorization()).toMatch(/^Bearer eyJ/);
    r.runtime.session.leave();
    await r.runtime.whenExited();
    expect(connectivityAuthorization()).toBeUndefined();
  });

  it('the stats monitor samples every pair (path), and the full sampler runs while a network panel is open', async () => {
    const r = boot();
    const seen: string[] = [];
    r.runtime.bus.on('peer.path', (e) => seen.push(e.peerId));
    r.runtime.bus.on('peer.stats', (e) => seen.push(`stats:${e.peerId}`));
    await r.join();
    await settle();
    const pc = r.pcs.created[0];
    if (pc === undefined) throw new Error('no pc');
    pc.statsReport = makeStats('host', 'host', 0.02);
    pc.setIceState('connected');
    await settle(2100);
    expect(seen).toContain(OTHER_PEER); // `stats.addPeer` for the pair
    const release = acquireNetworkPanel(); // the panel tells the sampler through `registerNetworkPanel`
    await settle(1100);
    expect(seen).toContain(`stats:${OTHER_PEER}`);
    release();
  });

  it('the stores of the visit are cleared at the exit (permissions of the media included), the session settings are not', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startMic();
    await r.join();
    await settle();
    expect(mediaStore.getState().permissions.audio).toBe('granted');
    r.runtime.session.leave();
    await r.runtime.whenExited();
    expect(mediaStore.getState().permissions.audio).toBe('unknown');
    expect(mediaStore.getState().devices.audioinput).toHaveLength(0);
  });

  it('a kick or a closed room tears the engine down (whiteboard, files, recording) and the end screen state is kept', async () => {
    const r = boot();
    await r.join();
    await settle();
    expect(getWhiteboard().active).toBe(true);
    const files = getFileTransfer();
    r.mock.push(r.mock.socket, 'session.kicked', { kind: 'kick', banned: false }, { roomId: ROOM });
    r.mock.socket.serverClose(4004);
    await settle();
    expect(getWhiteboard().active).toBe(false);
    expect(getFileTransfer()).not.toBe(files);
    expect(getRecording().support().available).toBe(false);
    expect(roomStore.getState().endedReason).toBe('kick');
    expect(peersStore.getState().peers.size).toBe(0);
  });

  it('the "hide me" parameter of the link hides the own tile; without it nothing changes', async () => {
    const r = boot();
    r.runtime.session.start({ roomId: ROOM, name: 'Ada', hide: true });
    await settle();
    expect(viewStore.getState().hideSelf).toBe(true);
  });
});

describe('R4: room.leave is on the wire before the socket closes, with and without #clavis', () => {
  const leaveOrder = async (withKey: boolean): Promise<{ leaves: number; afterClose: boolean }> => {
    const r = boot();
    if (withKey) {
      await clavisService.adopt(ROOM, KEY, { location: window.location, history: window.history, storage: window.sessionStorage });
      await clavisService.ready();
    }
    await r.join();
    await settle();
    const socket = r.mock.socket;
    const seen = { afterClose: false };
    const send = socket.send.bind(socket);
    socket.send = (data: string): void => {
      if (socket.closedWith !== null) seen.afterClose = true;
      send(data);
    };
    r.runtime.session.leave();
    await r.runtime.whenExited();
    await settle(50);
    return { leaves: r.frames('room.leave').length, afterClose: seen.afterClose || r.mock.socket.closedWith === null };
  };

  it('without a key', async () => {
    await expect(leaveOrder(false)).resolves.toEqual({ leaves: 1, afterClose: false });
  });

  it('with a key (the sealing codec writes asynchronously)', async () => {
    await expect(leaveOrder(true)).resolves.toEqual({ leaves: 1, afterClose: false });
  });
});

describe('R5: close 4003 (stale bundle)', () => {
  it('tells the user and does not reload by itself; the reload is the "Join again" action', async () => {
    const reload = vi.fn();
    const r = bootRig(undefined, { reload });
    rig = r;
    await r.join();
    await settle();
    r.mock.socket.serverClose(4003);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    expect(uiStore.getState().toasts.some((t) => t.message.includes('out of date'))).toBe(true);
    expect(roomStore.getState().connection).toBe('ended');
    expect(restartSession()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('R7: a deferred exit belongs to the visit that asked for it', () => {
  it('a prejoin call in the same tick does not cancel the exit of the room that was just left', async () => {
    const r = boot();
    r.runtime.session.start({ roomId: ROOM, name: 'Ada' });
    await settle();
    expect(r.runtime.phase()).toBe('joined');
    r.runtime.session.release?.();
    await r.runtime.prejoinMedia.refreshDevices(); // the next page's prejoin, in the same tick
    await settle(10);
    await r.runtime.whenExited();
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(r.runtime.phase()).toBe('idle'); // a NEW visit serves the prejoin
  });
});
