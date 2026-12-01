// P5-T11: the breakout migration against the REAL signaling client, bus, stores, mesh engine and local media, with fakes only at the
// edges (the server, `RTCPeerConnection`, `getUserMedia`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { breakout, clavisService, getEditorSession, loadEditorSession } from './services';
import { OTHER_PEER, roomJoinedPayload } from '../core/signaling/testing/MockSignalingBus';
import { bootRig, otherPeer, ROOM, settle, TS, type Rig } from './roomTesting';
import { breakoutStore } from '../store/breakoutStore';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { transferStore } from '../store/transferStore';
import { uiStore } from '../store/uiStore';
import { resetRoomScopedStores } from '../store/bindings';

const SUB = `${ROOM}~b1-0123456789ab`;
const THIRD = '0190a5c2-7e00-7000-8000-00000000f003';
const TICKET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwIn0.c2lnbmF0dXJl';
const STATE = { active: true, isManager: false, now: TS, isMain: false, room: { index: 0, name: 'Room 1' }, endsAt: TS + 600_000, allowReturn: true, helpRequested: false };

let rig: Rig | null = null;

/** The hub: a join of the sub-room with a valid ticket moves the session; everything else is what `bootRig` does. */
function serveBreakout(r: Rig, over: { deny?: Record<string, unknown>; ackOf?: (frame: { id: string }) => void } = {}): void {
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join' && frame.roomId === SUB) {
      if (over.deny !== undefined) r.mock.push(socket, 'room.denied', over.deny, { ackOf: frame.id, roomId: SUB });
      else r.mock.push(socket, 'room.joined', roomJoinedPayload(SUB, { mainRoomId: ROOM, peers: [otherPeer(THIRD)], breakout: STATE }), { ackOf: frame.id, roomId: SUB });
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
}

const order = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ roomId: SUB, roomName: 'Room 1', isMain: false, reason: 'host', ticket: TICKET, expiresAt: TS + 12 * 3_600_000, ...over });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TS);
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  uiStore.getState().resetRoom();
});
afterEach(async () => {
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  vi.useRealTimers();
});

describe('breakout migration: the same session, the same connection', () => {
  it('on breakout.move: one room.join with the ticket on the same socket, the old mesh closed, the new one built, the local media untouched', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.runtime.prejoinMedia.startMic();
    await r.runtime.prejoinMedia.startCam();
    await r.join();
    await settle();
    serveBreakout(r);
    const socket = r.mock.socket;
    const sockets = r.mock.sockets.length;
    const before = r.pcs.created.length;
    expect(before).toBe(1);
    const mic = mediaStore.getState().local.mic.stream;
    expect(mic).not.toBeNull();

    r.mock.push(socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();

    const joins = r.frames('room.join');
    expect(joins).toHaveLength(2); // the first join and the move
    expect(joins[1]?.roomId).toBe(SUB);
    expect(joins[1]?.payload.breakoutTicket).toBe(TICKET);
    expect(r.mock.sockets).toHaveLength(sockets); // no reconnection: the same WebSocket
    expect(r.frames('room.leave')).toHaveLength(0); // the server transfers the session atomically
    expect(roomStore.getState()).toMatchObject({ roomId: SUB, mainRoomId: ROOM, connection: 'joined' });
    expect(roomStore.getState().breakout.myRoom).toEqual({ index: 0, name: 'Room 1' });
    expect([...peersStore.getState().peers.keys()]).toEqual([THIRD]); // the old room's peers are gone from the store
    // the old PeerConnection is closed and one is open for the peer of the new room
    const old = r.pcs.created.slice(0, before);
    expect(old.every((pc) => pc.connectionState === 'closed')).toBe(true);
    const fresh = r.pcs.created.slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh.every((pc) => pc.connectionState !== 'closed')).toBe(true);
    // the camera and the microphone are the same tracks, still live
    expect(mediaStore.getState().local.mic.stream).toBe(mic);
    expect(r.devices.tracks.every((t) => t.readyState === 'live')).toBe(true);
    expect(breakoutStore.getState().migration.status).toBe('idle');
    expect(r.runtime.phase()).toBe('joined');
    // the ticket is kept for a reload, in sessionStorage under the main room
    expect(JSON.parse(window.sessionStorage.getItem(`aedes.bo.${ROOM}`) ?? 'null')).toBeNull(); // the rig stores in its own FakeStorage
    const fake = r.env.signaling?.storage as { getItem(k: string): string | null };
    expect(JSON.parse(fake.getItem(`aedes.bo.${ROOM}`) ?? 'null')).toMatchObject({ roomId: SUB, ticket: TICKET });
  });

  it('cancels the file transfers that were running, tells the user, and the new room starts without them', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r);
    transferStore.getState().upsert({
      id: 'a'.repeat(32),
      peerId: OTHER_PEER,
      direction: 'send',
      name: 'notes.pdf',
      size: 10,
      bytes: 3,
      speed: 0,
      status: 'transferring',
      executable: false,
      private: false,
      via: 'channel',
      saveMode: null,
      canSave: false,
      saved: false,
      verified: null,
      reason: null,
      createdAt: 1,
    });
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().roomId).toBe(SUB);
    expect(transferStore.getState().transfers.size).toBe(0);
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('File transfers cancelled because you changed room: 1');
    expect(uiStore.getState().toasts.some((t) => t.message === 'You moved to Room 1.')).toBe(true);
  });

  it('a move that the hub refuses (family full) leaves the user in the room they are in, with the mesh intact and no end screen', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r, { deny: { reason: 'full' } });
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState()).toMatchObject({ roomId: ROOM, connection: 'joined', deniedReason: null });
    expect(moderationStore.getState().end).toBeNull();
    expect(r.pcs.created).toHaveLength(1);
    expect(r.pcs.created[0]?.connectionState).not.toBe('closed');
    expect(peersStore.getState().peers.has(OTHER_PEER)).toBe(true);
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('The room is full. You stay where you are.');
    expect(r.runtime.phase()).toBe('joined');
  });

  it('a ticket that the hub refuses sends a user of a sub-room back to the main room, without the ticket', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r);
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().roomId).toBe(SUB);
    await settle(1500); // the client paces room.join at one a second
    // closing: the order to the main room carries a ticket the hub no longer accepts
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'room.join' && frame.roomId === ROOM && frame.payload.breakoutTicket !== undefined) {
        r.mock.push(socket, 'room.denied', { reason: 'unauthorized', detail: 'breakout_ticket' }, { ackOf: frame.id, roomId: ROOM });
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    r.mock.push(r.mock.socket, 'breakout.move', order({ roomId: ROOM, roomName: ROOM, isMain: true, reason: 'closed', ticket: 'stale.jwt.value' }), { roomId: SUB });
    await settle();
    const joins = r.frames('room.join');
    expect(joins.map((j) => [j.roomId, j.payload.breakoutTicket !== undefined])).toEqual([
      [ROOM, false],
      [SUB, true],
      [ROOM, true],
      [ROOM, false],
    ]);
    expect(roomStore.getState()).toMatchObject({ roomId: ROOM, connection: 'joined' });
    expect(moderationStore.getState().end).toBeNull();
    const fake = r.env.signaling?.storage as { getItem(k: string): string | null };
    expect(fake.getItem(`aedes.bo.${ROOM}`)).toBeNull();
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('Your breakout room is no longer available. You are in the main room.');
  });

  it('leaving the room forgets the ticket and releases every listener (nothing of the migration outlives the visit)', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r);
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    const fake = r.env.signaling?.storage as { getItem(k: string): string | null };
    expect(fake.getItem(`aedes.bo.${ROOM}`)).not.toBeNull();
    await r.runtime.dispose();
    rig = null;
    expect(fake.getItem(`aedes.bo.${ROOM}`)).toBeNull();
    expect(r.runtime.bus.listenerCount()).toBe(0);
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });
});

describe('breakout migration: what the old room leaves behind', () => {
  it('the shared document (Yjs session) of the old room is closed by the move, and a new one never carries its content to the peers of the new room', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r);
    const old = await loadEditorSession();
    old.content.getMap('probe').set('k', 'old-room-content');
    const destroy = vi.spyOn(old, 'destroy');
    const channels = (): number => r.pcs.created.reduce((n, pc) => n + pc.channels.reduce((m, c) => m + c.sent.length, 0), 0);
    // a resume or a snapshot of the SAME room keeps it
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], resumed: true }), { roomId: ROOM });
    await settle();
    expect(getEditorSession()).toBe(old);
    expect(destroy).not.toHaveBeenCalled();

    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().roomId).toBe(SUB);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(getEditorSession()).toBeNull();
    const sentBefore = channels();
    const fresh = await loadEditorSession();
    expect(fresh).not.toBe(old);
    expect(fresh.content.getMap('probe').get('k')).toBeUndefined();
    await settle();
    expect(channels()).toBe(sentBefore); // nothing of the old document went to the new peers
  });

  it('a move that ends in the lobby of the main room releases the old room (no room.joined will): connections closed, room state cleared, document closed', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r);
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().roomId).toBe(SUB);
    await settle(1500);
    const session = await loadEditorSession();
    const destroy = vi.spyOn(session, 'destroy');
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'room.join' && frame.roomId === ROOM) {
        r.mock.push(socket, 'lobby.waiting', { position: 1, since: TS }, { ackOf: frame.id, roomId: ROOM });
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    r.mock.push(r.mock.socket, 'breakout.move', order({ roomId: ROOM, roomName: ROOM, isMain: true, reason: 'closed', ticket: 'x.y.z' }), { roomId: SUB });
    await settle();
    expect(roomStore.getState().connection).toBe('lobby');
    expect(r.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
    expect(peersStore.getState().peers.size).toBe(0);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(r.runtime.phase()).toBe('lobby');
    expect(uiStore.getState().toasts.some((t) => t.message.includes('back in the main room'))).toBe(false); // nothing "moved": the user waits
  });

  it('a refused move keeps the running file transfers; a successful one cancels and forgets them', async () => {
    const row = {
      id: 'b'.repeat(32), peerId: OTHER_PEER, direction: 'send' as const, name: 'notes.pdf', size: 10, bytes: 3, speed: 0, status: 'transferring' as const, executable: false, private: false,
      via: 'channel' as const, saveMode: null, canSave: false, saved: false, verified: null, reason: null, createdAt: 1,
    };
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    serveBreakout(r, { deny: { reason: 'full' } });
    transferStore.getState().upsert(row);
    r.mock.push(r.mock.socket, 'breakout.move', order(), { roomId: ROOM });
    await settle();
    expect(roomStore.getState().roomId).toBe(ROOM);
    expect(transferStore.getState().transfers.has(row.id)).toBe(true); // still there: nothing was cancelled
    expect(uiStore.getState().toasts.map((t) => t.message).join('|')).not.toContain('File transfers cancelled');
  });
});

describe('breakout commands over the wire', () => {
  it('open, move, broadcast, help, close and refresh go out as the protocol requests and come back as outcomes', async () => {
    const r = (rig = bootRig([otherPeer()]));
    await r.join();
    await settle();
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      switch (frame.type) {
        case 'breakout.open':
          r.mock.ack(socket, frame.id, true, { sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }], skipped: [] });
          return true;
        case 'breakout.move':
          r.mock.ack(socket, frame.id, true, { moved: true });
          return true;
        case 'breakout.broadcast':
          r.mock.ack(socket, frame.id, true, { delivered: 2 });
          return true;
        case 'breakout.help':
          r.mock.ack(socket, frame.id, false, undefined, 'breakout.help_pending');
          return true;
        case 'breakout.state':
          r.mock.ack(socket, frame.id, true, { ...STATE, isManager: true, isMain: true, room: undefined, rooms: [{ index: 0, name: 'Room 1', members: [] }], mainMembers: [] });
          return true;
        case 'breakout.close':
        case 'breakout.join':
        case 'breakout.return':
          r.mock.ack(socket, frame.id, true);
          return true;
        default:
          return base?.(socket, frame) ?? false;
      }
    };
    const run = async <T,>(p: Promise<T>): Promise<T> => {
      await settle(400); // the client paces breakout.* requests too
      return p;
    };
    await expect(run(breakout.open({ rooms: ['Room 1'], durationMin: 30, allowReturn: true, assignments: { [OTHER_PEER]: 0 } }))).resolves.toEqual({
      ok: true,
      value: { sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }], skipped: [] },
    });
    expect(r.frames('breakout.open')[0]?.payload).toEqual({ rooms: ['Room 1'], durationMin: 30, allowReturn: true, assignments: { [OTHER_PEER]: 0 } });
    await expect(run(breakout.move(OTHER_PEER, 0))).resolves.toEqual({ ok: true, value: { moved: true } });
    expect(r.mock.socket.framesOf('breakout.move')[0]).toMatchObject({ targetPeerId: OTHER_PEER, payload: { roomIndex: 0 } });
    await expect(run(breakout.broadcast('hello'))).resolves.toEqual({ ok: true, value: { delivered: 2 } });
    expect(r.frames('breakout.broadcast')[0]?.payload).toEqual({ message: 'hello' }); // no roomIndex = every room
    await expect(run(breakout.broadcast('hi', 0))).resolves.toEqual({ ok: true, value: { delivered: 2 } });
    expect(r.frames('breakout.broadcast')[1]?.payload).toEqual({ message: 'hi', roomIndex: 0 });
    await expect(run(breakout.help())).resolves.toEqual({ ok: false, code: 'breakout.help_pending' });
    await expect(run(breakout.close())).resolves.toEqual({ ok: true, value: undefined });
    await expect(run(breakout.join(-1))).resolves.toEqual({ ok: true, value: undefined });
    await expect(run(breakout.returnToMain())).resolves.toEqual({ ok: true, value: undefined });
    await expect(run(breakout.refresh())).resolves.toEqual({ ok: true, value: undefined });
    expect(roomStore.getState().breakout.state?.rooms).toHaveLength(1); // the answer is the state the store shows
  });

  it('is inert (client.disconnected) with no visit, and never throws', async () => {
    await expect(breakout.open({ rooms: ['a'], durationMin: 0, allowReturn: false, assignments: {} })).resolves.toEqual({ ok: false, code: 'client.disconnected' });
    await expect(breakout.help()).resolves.toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('asks for the manager state again when the snapshot came without the lists of rooms', async () => {
    const r = (rig = bootRig([otherPeer()]));
    r.mock.welcomeOver = { features: { lobby: true, breakout: true, fileTransfer: { enabled: true, maxBytes: 1 << 30 } } };
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'room.join') {
        r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], breakout: { ...STATE, isManager: true, isMain: true, room: undefined } }), { ackOf: frame.id, roomId: ROOM });
        return true;
      }
      if (frame.type === 'breakout.state') {
        r.mock.ack(socket, frame.id, true, { ...STATE, isManager: true, isMain: true, room: undefined, rooms: [{ index: 0, name: 'Room 1', members: [] }], mainMembers: [] });
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    await r.join();
    await settle();
    expect(r.frames('breakout.state')).toHaveLength(1);
    expect(roomStore.getState().breakout.state?.rooms).toHaveLength(1);
  });
});
