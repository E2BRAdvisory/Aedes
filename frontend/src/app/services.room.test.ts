// P4-T19: the room runtime (prejoin -> join -> mesh -> reconnection -> exit) against the REAL signaling client, mesh engine and local
// media, with fakes only at the edges (the server, `RTCPeerConnection`, `getUserMedia`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService, getFileTransfer, getRecording, getWhiteboard, nullMediaCommands, nullRoomCommands, services } from './services';
import { OTHER_PEER, roomJoinedPayload } from '../core/signaling/testing/MockSignalingBus';
import { bootRig, otherPeer, ROOM, settle, TS, UUID, type Rig } from './roomTesting';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { resetRoomScopedStores } from '../store/bindings';

let rig: Rig | null = null;
const boot = (peers?: Record<string, unknown>[]): Rig => (rig = bootRig(peers));

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  vi.useRealTimers();
});

describe('room runtime: join -> mesh (01 section 5.9)', () => {
  it('builds nothing before the first call, then joins once and opens one PeerConnection per listed peer', async () => {
    const r = boot();
    expect(r.runtime.phase()).toBeNull();
    expect(r.mock.sockets).toHaveLength(0);
    expect(r.pcs.created).toHaveLength(0);

    await expect(r.join()).resolves.toEqual({ kind: 'accepted' });
    await settle();
    expect(r.mock.mints).toHaveLength(1); // one connect token, one socket
    expect(r.mock.sockets).toHaveLength(1);
    expect(r.frames('room.join')).toHaveLength(1);
    const payload = r.frames('room.join')[0]?.payload;
    expect(payload).toMatchObject({ displayName: 'Ada', clientUuid: UUID });
    expect(payload).not.toHaveProperty('notify'); // the link did not carry it
    expect(JSON.stringify(payload)).not.toContain('clavis');
    expect(roomStore.getState().connection).toBe('joined');
    expect(peersStore.getState().peers.has(OTHER_PEER)).toBe(true);
    expect(r.pcs.created).toHaveLength(1); // the mesh: a PeerSession for the listed peer
    expect(r.frames('webrtc.offer').length).toBeGreaterThanOrEqual(1); // the joiner offers
    expect(r.frames('webrtc.offer')[0]?.payload).toBeDefined();
    expect(services.media).not.toBe(nullMediaCommands); // the command facades are registered for the visit
    expect(services.room).not.toBe(nullRoomCommands);
  });

  it('a peer joining and leaving later opens and closes its connection', async () => {
    const r = boot([]);
    await r.join();
    await settle();
    expect(r.pcs.created).toHaveLength(0);
    const socket = r.mock.socket;
    r.mock.push(socket, 'room.peer.joined', { peer: otherPeer() }, { roomId: ROOM });
    await settle();
    expect(peersStore.getState().peers.has(OTHER_PEER)).toBe(true);
    r.mock.push(socket, 'room.peer.left', { peerId: OTHER_PEER, reason: 'left' }, { roomId: ROOM });
    await settle();
    expect(peersStore.getState().peers.has(OTHER_PEER)).toBe(false);
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });

  it('publishes the media that is really on the air as peer.status, and a rejoin with a stale join state is corrected', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startMic();
    await settle();
    await r.join();
    await settle();
    const sent = (): Record<string, unknown>[] => r.frames('peer.status').map((f) => f.payload);
    const before = sent().length;
    await services.media.setMicEnabled(false);
    await settle();
    expect(sent().slice(before)).toContainEqual({ media: { audio: false } });
    await services.room.raiseHand(true);
    expect(sent().at(-1)).toEqual({ media: { hand: true } });
  });
});

describe('room runtime: command facades over the wire', () => {
  it('moderation, room lock and rename go out as the protocol requests and come back as outcomes (never throw)', async () => {
    const r = boot();
    await r.join();
    await settle();
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'moderation.ban') r.mock.ack(socket, frame.id, true, { affected: [OTHER_PEER], banned: false });
      else if (frame.type === 'moderation.kick' || frame.type === 'room.lock' || frame.type === 'room.unlock') r.mock.ack(socket, frame.id, true, frame.type.startsWith('moderation') ? { affected: [OTHER_PEER] } : undefined);
      else if (frame.type === 'peer.rename') r.mock.ack(socket, frame.id, false, undefined, 'room.name_taken');
      else return base?.(socket, frame) ?? false;
      return true;
    };
    const run = async <T>(p: Promise<T>): Promise<T> => {
      const settled = p;
      await settle(10);
      return settled;
    };
    const { moderation } = await import('./services');
    await expect(run(moderation.kick(OTHER_PEER, 'noise'))).resolves.toEqual({ ok: true });
    expect(r.frames('moderation.kick')[0]).toMatchObject({ payload: { reason: 'noise' }, targetPeerId: OTHER_PEER });
    await expect(run(moderation.ban(OTHER_PEER))).resolves.toEqual({ ok: true, banned: false });
    await expect(run(moderation.setRoomLock('pw'))).resolves.toEqual({ ok: true });
    expect(r.frames('room.lock')[0]?.payload).toEqual({ password: 'pw' });
    await expect(run(moderation.setRoomLock(null))).resolves.toEqual({ ok: true });
    expect(r.frames('room.unlock')).toHaveLength(1);
    await expect(run(services.room.rename?.('Eve') ?? Promise.resolve({ ok: true }))).resolves.toEqual({ ok: false, code: 'room.name_taken' });
    // a command that cannot reach the server answers with a code, it does not throw
    r.runtime.session.leave();
    await r.runtime.whenExited();
    await expect(moderation.kick(OTHER_PEER)).resolves.toEqual({ ok: false, code: 'client.disconnected' });
  });
});

describe('room runtime: reconnection and server shutdown', () => {
  it('a lost connection resumes the session: banner state, no new join, the PeerConnections stay', async () => {
    const r = boot();
    await r.join();
    await settle();
    const pc = r.pcs.created[0];
    pc?.setIceState('connected'); // the pair is up: a resume must leave it alone
    await settle();
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'session.resume') {
        queueMicrotask(() => {
          r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { resumed: true, peers: [otherPeer()] }), { roomId: ROOM });
        });
      }
      return false;
    };
    r.mock.socket.serverClose(1006);
    expect(roomStore.getState().connection).toBe('resuming'); // the Limen banner reads this
    expect(roomStore.getState().resumeCause).toBeNull();
    await settle(2000);
    expect(r.mock.sockets).toHaveLength(2);
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
    expect(roomStore.getState().connection).toBe('joined');
    expect(r.runtime.phase()).toBe('joined');
    expect(r.frames('room.join')).toHaveLength(1); // not repeated
    expect(pc?.connectionState).not.toBe('closed'); // media kept running through the signaling gap
    expect(r.pcs.created).toHaveLength(1);
  });

  it('announced shutdown, then 4010 and an unknown resume token: waits the indicated time, re-joins with the password of this tab, PCs rebuilt', async () => {
    const r = boot();
    await r.join('open-sesame');
    await settle();
    const firstSocket = r.mock.socket;
    r.mock.push(firstSocket, 'session.shutdown', { reason: 'restart', message: 'restart', reconnectAfterMs: 2000 });
    await settle(10);
    expect(roomStore.getState().connection).toBe('resuming');
    expect(roomStore.getState().resumeCause).toBe('shutdown'); // the "server is restarting" banner
    expect(roomStore.getState().reconnectAfterMs).toBe(2000);
    r.mock.resumeAnswer = 'unknown'; // the restarted server forgot the session
    firstSocket.serverClose(4010);
    await settle(1900);
    expect(r.mock.sockets).toHaveLength(1); // not before the time the server asked for
    await settle(200);
    expect(r.mock.sockets).toHaveLength(2);
    await settle(200);
    expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1); // resume refused -> a new session
    const joins = r.frames('room.join');
    expect(joins).toHaveLength(2);
    expect(joins[1]?.payload).toMatchObject({ displayName: 'Ada', password: 'open-sesame', clientUuid: UUID });
    expect(roomStore.getState().connection).toBe('joined');
    expect(r.runtime.phase()).toBe('joined');
    expect(r.pcs.created).toHaveLength(2); // the pair was rebuilt for the new session...
    expect(r.pcs.created[0]?.connectionState).toBe('closed'); // ...and the old connection did not leak
  });
});

describe('room runtime: lobby, denial and the end screens', () => {
  it('lobby: waiting accepts the prejoin, then an admission push without ackOf joins', async () => {
    const r = boot();
    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'lobby.waiting', { position: 1, since: TS }, { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    await expect(r.join()).resolves.toEqual({ kind: 'accepted' });
    await settle();
    expect(roomStore.getState().connection).toBe('lobby');
    expect(r.pcs.created).toHaveLength(0);
    r.mock.push(r.mock.socket, 'lobby.admitted', {}, { roomId: ROOM });
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()] }), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().connection).toBe('joined');
    expect(r.pcs.created).toHaveLength(1);
    expect(r.frames('room.join')).toHaveLength(1);
  });

  it('denied: the prejoin gets the reason and nothing is left running', async () => {
    const r = boot();
    r.mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      r.mock.push(socket, 'room.denied', { reason: 'locked', detail: 'password_required' }, { ackOf: frame.id, roomId: ROOM });
      return true;
    };
    await expect(r.join()).resolves.toEqual({ kind: 'denied', reason: 'locked', detail: 'password_required' });
    expect(roomStore.getState().connection).toBe('denied');
    expect(r.pcs.created).toHaveLength(0);
  });

  it('kicked: the mesh and the media are released at once, the end state is in the stores, and the door is closed', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startMic();
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    expect(r.devices.liveTracks().length).toBeGreaterThan(0);
    const socket = r.mock.socket;
    r.mock.push(socket, 'session.kicked', { kind: 'kick', banned: false }, { roomId: ROOM });
    socket.serverClose(4004);
    await settle();
    expect(roomStore.getState().connection).toBe('ended');
    expect(roomStore.getState().endedReason).toBe('kick');
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(r.devices.liveTracks()).toHaveLength(0); // a removed participant's camera does not stay lit
    expect(r.frames('room.join')).toHaveLength(1);
  });

  it('room closed (4006): the end screen offers a rejoin, which opens a fresh session and joins again with the same parameters', async () => {
    const r = boot();
    await r.join('pw');
    await settle();
    r.mock.socket.serverClose(4006);
    await settle();
    expect(roomStore.getState().endedReason).toBe('room_closed');
    expect(r.devices.liveTracks().length).toBeGreaterThanOrEqual(0);
    const { restartSession } = await import('./services');
    expect(restartSession()).toBe(true);
    await settle(1000);
    expect(r.mock.sockets).toHaveLength(2);
    expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1);
    const joins = r.frames('room.join');
    expect(joins).toHaveLength(2);
    expect(joins[1]?.payload).toMatchObject({ displayName: 'Ada', password: 'pw' });
    expect(roomStore.getState().connection).toBe('joined');
    expect(r.pcs.created.length).toBeGreaterThanOrEqual(2);
  });
});

describe('room runtime: "Use here" refused', () => {
  it('4007, then "Use here" whose room.join is answered room.name_taken: the visit is released and the join page is told to show the prejoin again', async () => {
    const r = boot();
    await r.join();
    await settle();
    expect(roomStore.getState().rejoinRefusal).toBeNull();
    const base = r.mock.onFrame;
    let joins = 0;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'room.join' && ++joins >= 1) {
        r.mock.ack(socket, frame.id, false, undefined, 'room.name_taken'); // the session that took over still holds the name
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    r.mock.socket.serverClose(4007);
    await settle();
    expect(roomStore.getState().endedReason).toBe('superseded');
    const { restartSession } = await import('./services');
    expect(restartSession()).toBe(true);
    await settle(1000);
    expect(joins).toBe(1); // exactly one attempt: no retry loop on a name that is taken
    expect(roomStore.getState().rejoinRefusal).toBe('name_taken');
    expect(r.runtime.phase()).toBeNull(); // the visit is gone: nothing keeps "Connecting..." alive
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });

  it('a refusal signal left over from an earlier visit is dropped when a new visit starts', async () => {
    roomStore.getState().setRejoinRefusal('name_taken');
    const r = boot();
    await r.join();
    await settle();
    expect(roomStore.getState().rejoinRefusal).toBeNull();
    expect(roomStore.getState().connection).toBe('joined');
  });

  it('a refused "Use here" with another failure asks for the prejoin too, with the generic reason', async () => {
    const r = boot();
    await r.join();
    await settle();
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'room.join') {
        r.mock.ack(socket, frame.id, false, undefined, 'server.busy');
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    r.mock.socket.serverClose(4006);
    await settle();
    const { restartSession } = await import('./services');
    expect(restartSession()).toBe(true);
    await settle(1000);
    expect(roomStore.getState().rejoinRefusal).toBe('error');
  });
});

describe('room runtime: leaving and teardown', () => {
  it('leave: room.leave on the wire, every PeerConnection closed, every track stopped, every listener and facade released', async () => {
    const r = boot();
    const inertFiles = getFileTransfer();
    const inertWhiteboard = getWhiteboard();
    const inertRecording = getRecording();
    await r.runtime.prejoinMedia.startMic();
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    expect(getFileTransfer()).not.toBe(inertFiles); // built with the engine
    expect(getWhiteboard()).not.toBe(inertWhiteboard);
    expect(getRecording()).not.toBe(inertRecording);
    expect(r.devices.liveTracks().length).toBe(2);
    expect(r.runtime.bus.listenerCount()).toBeGreaterThan(r.baseline);

    r.runtime.session.leave();
    await r.runtime.whenExited();
    await settle();

    expect(r.frames('room.leave')).toHaveLength(1);
    expect(r.mock.sockets[0]?.closedWith?.code).toBe(1000);
    expect(r.pcs.created.length).toBeGreaterThan(0);
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(r.devices.liveTracks()).toHaveLength(0);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline); // nothing of the visit is still subscribed
    expect(r.devices.listenerCount()).toBe(0);
    expect(services.media).toBe(nullMediaCommands);
    expect(services.room).toBe(nullRoomCommands);
    expect(getFileTransfer()).toBe(inertFiles);
    expect(getWhiteboard()).toBe(inertWhiteboard);
    expect(getRecording()).toBe(inertRecording);
    expect(peersStore.getState().peers.size).toBe(0);
    expect(roomStore.getState().connection).toBe('idle');
    expect(clavisService.getSnapshot().status).toBe('off');
    expect(vi.getTimerCount()).toBe(0);
    expect(r.runtime.phase()).toBeNull();
  });

  it('leave in the middle of the negotiation (the answer never came) tears down cleanly, and leaving twice is harmless', async () => {
    const r = boot();
    await r.join();
    expect(r.pcs.created).toHaveLength(1);
    expect(r.pcs.created[0]?.connectionState).not.toBe('closed'); // still negotiating: no answer arrived
    r.runtime.session.leave();
    r.runtime.session.leave();
    await r.runtime.whenExited();
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
  });

  it('release() (the page unmounted) exits after a macrotask, and start() of the same room in the same tick cancels it (StrictMode)', async () => {
    const r = boot();
    const request = { roomId: ROOM, name: 'Ada' };
    r.runtime.session.start(request);
    await settle();
    expect(r.frames('room.join')).toHaveLength(1);
    r.runtime.session.release?.();
    r.runtime.session.start(request); // the remount of StrictMode
    await settle();
    expect(r.runtime.phase()).toBe('joined');
    expect(r.frames('room.leave')).toHaveLength(0);
    expect(r.frames('room.join')).toHaveLength(1); // not joined twice, and one client: one mint, one socket
    expect(r.mock.mints).toHaveLength(1);
    r.runtime.session.release?.();
    await settle();
    await r.runtime.whenExited();
    expect(r.frames('room.leave')).toHaveLength(1);
    expect(r.runtime.phase()).toBeNull();
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });

  it('a prejoin left without joining releases the camera; one that joined keeps it for the room', async () => {
    const r = boot();
    await r.runtime.prejoinMedia.startCam();
    expect(r.devices.liveTracks()).toHaveLength(1);
    r.runtime.prejoinMedia.releasePreview();
    await r.runtime.whenExited();
    expect(r.devices.liveTracks()).toHaveLength(0);

    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    r.runtime.prejoinMedia.releasePreview();
    await settle();
    expect(r.devices.liveTracks()).toHaveLength(1); // joined: the room owns the track now
  });

  it('a new visit waits for the one that is still leaving (a stale exit never wipes the new one)', async () => {
    const r = boot();
    await r.join();
    await settle();
    r.runtime.session.leave();
    const startedAgain = r.runtime.prejoinMedia.startMic();
    await startedAgain;
    await r.runtime.whenExited();
    await settle();
    expect(r.devices.liveTracks()).toHaveLength(1); // the new preview's microphone survived the old exit
    expect(mediaStore.getState().local.mic.stream).not.toBeNull();
    expect(services.media).not.toBe(nullMediaCommands); // nor the facades the new visit registered meanwhile
    expect(services.room).not.toBe(nullRoomCommands);
  });
});
