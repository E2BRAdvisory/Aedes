import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventBus } from '../core/events/EventBus';
import { FileNet } from '../core/webrtc/testing/fileNet';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { peerInfo } from '../store/testing';
import { transferStore } from '../store/transferStore';
import { buildFileTransfer, getFileTransfer, setFileTransfer, type FileTransferCommands } from './services';

const A = 'peer-a';
const B = 'peer-b';
const C = 'peer-c';
const tid = 'cd'.repeat(16);

function rig(connect = true) {
  const net = new FileNet([A, B, C], { noEngine: [A] });
  if (connect) {
    net.connect(A, B);
    net.connect(A, C);
  }
  const bus = new EventBus();
  const request = vi.fn(() => Promise.resolve({ kind: 'ack' }));
  const send = vi.fn(() => true);
  const handle = buildFileTransfer({ mux: net.node(A).mux, bus, client: { request, send } as never, options: { picker: null, clock: net.clock } });
  peersStore.getState().setPeers(peerInfo(A), [peerInfo(B), peerInfo(C)]);
  return { net, bus, request, send, handle };
}

afterEach(() => {
  transferStore.getState().reset();
  peersStore.getState().reset();
  roomStore.setState({ serverInfo: null });
  setFileTransfer(null);
});

describe('file transfer facade (P5-T04)', () => {
  it('is inert until the wiring registers the commands', async () => {
    const c = getFileTransfer();
    expect(c.send([], undefined)).toEqual({ started: 0, refused: ['disabled'] });
    expect(await c.accept('x')).toBe('failed');
    expect(c.supportsDiskSave()).toBe(false);
    const real = {} as FileTransferCommands;
    expect(setFileTransfer(real)).not.toBe(real);
    expect(getFileTransfer()).toBe(real);
    setFileTransfer(null);
    expect(getFileTransfer().supportsDiskSave()).toBe(false);
  });

  it('sends to every other participant, or privately to one, and feeds the store', async () => {
    const { net, handle } = rig();
    const file = new File([new Uint8Array(1000)], 'a.bin');
    const all = handle.commands.send([file], undefined);
    expect(all).toEqual({ started: 2, refused: [] });
    await net.settle();
    expect([...transferStore.getState().transfers.values()].map((t) => t.peerId).sort()).toEqual([B, C]);
    const one = handle.commands.send([file], C);
    expect(one.started).toBe(1);
    expect([...transferStore.getState().transfers.values()].filter((t) => t.private)).toHaveLength(1);
    handle.dispose();
  });

  it('refuses when file sharing is disabled by the server or the file is above the server limit', () => {
    const { handle } = rig();
    roomStore.setState({ serverInfo: { features: { fileTransfer: { enabled: false, maxBytes: 100 } } } as never });
    expect(handle.commands.send([new File(['x'], 'x')], undefined).refused).toEqual(['disabled']);
    roomStore.setState({ serverInfo: { features: { fileTransfer: { enabled: true, maxBytes: 10 } } } as never });
    expect(handle.commands.send([new File([new Uint8Array(11)], 'x')], undefined).refused).toEqual(['too_large']);
    handle.dispose();
  });

  it('routes the signaling fallbacks: file.meta for a peer without an open channel, abort when cancelling', () => {
    const { net, request, send, handle } = rig(false);
    net.connect(A, B, { open: false });
    net.connect(A, C, { open: false });
    const res = handle.commands.send([new File([new Uint8Array(100)], 'x.bin')], B);
    expect(res.started).toBe(1);
    expect(request).toHaveBeenCalledWith('file.meta', { transferId: expect.stringMatching(/^[0-9a-f]{32}$/) as string, meta: { name: 'x.bin', size: 100, mime: '', sha256: true } }, { targetPeerId: B });
    const id = [...transferStore.getState().transfers.keys()][0] as string;
    handle.commands.cancel(id);
    expect(send).toHaveBeenCalledWith('file.abort', { transferId: id }, { targetPeerId: B });
    handle.dispose();
  });

  it('turns bus events into engine calls: file.meta, file.abort, file.receive_abort and room.peer.left', () => {
    const { bus, handle } = rig();
    bus.emit('file.meta', { id: '1', type: 'file.meta', senderId: B, timestamp: 1, payload: { transferId: tid, meta: { name: 'm.bin', size: 5, mime: '', sha256: false } } } as never);
    expect(transferStore.getState().transfers.get(tid)).toMatchObject({ status: 'announced', via: 'signaling', peerId: B });
    bus.emit('file.abort', { id: '2', type: 'file.abort', senderId: C, timestamp: 1, payload: { transferId: tid } } as never);
    expect(transferStore.getState().transfers.get(tid)?.status).toBe('announced'); // not its owner
    bus.emit('room.peer.left', { id: '3', type: 'room.peer.left', timestamp: 1, payload: { peerId: B } } as never);
    expect(transferStore.getState().transfers.get(tid)).toMatchObject({ status: 'failed', reason: 'peer_left' });
    // a frame without a server-set sender id is ignored
    bus.emit('file.meta', { id: '4', type: 'file.meta', timestamp: 1, payload: { transferId: 'ef'.repeat(16), meta: { name: 'm.bin', size: 5, mime: '', sha256: false } } } as never);
    expect(transferStore.getState().transfers.has('ef'.repeat(16))).toBe(false);
    handle.dispose();
  });

  it('releases listeners, rows and engine on room.exit and on dispose (idempotent)', () => {
    const { bus, handle } = rig();
    handle.commands.send([new File([new Uint8Array(100)], 'x.bin')], undefined);
    expect(transferStore.getState().transfers.size).toBe(2);
    expect(bus.listenerCount('file.meta')).toBe(1);
    bus.emit('room.exit', { reason: 'user' });
    expect(transferStore.getState().transfers.size).toBe(0);
    for (const t of ['file.meta', 'file.abort', 'file.receive_abort', 'room.peer.left', 'room.exit'] as const) expect(bus.listenerCount(t)).toBe(0);
    handle.dispose();
    handle.dispose();
    // after disposal the commands do nothing and nothing leaks into the store
    expect(handle.commands.send([new File([new Uint8Array(100)], 'x.bin')], undefined).started).toBe(0);
    expect(transferStore.getState().transfers.size).toBe(0);
  });
});
