// P5-T01: the chat engine over REAL DataChannelMux instances joined by fake DataChannels, with a fake server for the relay fallback.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type CoreEvents, type EventBus } from '../core/events/EventBus';
import { ChatController } from '../core/webrtc/ChatController';
import { FileNet } from '../core/webrtc/testing/fileNet';
import { bindStores } from '../store/bindings';
import { chatStore } from '../store/chatStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { peerInfo } from '../store/testing';

const A = '0190a5c2-7e00-7000-8000-00000000000a';
const B = '0190a5c2-7e00-7000-8000-00000000000b';
const C = '0190a5c2-7e00-7000-8000-00000000000c';

interface Member {
  id: string;
  bus: EventBus;
  controller: ChatController;
  dcMsgs: CoreEvents['dc.chat.msg'][];
  relays: CoreEvents['chat.relay'][];
}

let net: FileNet;
let members: Map<string, Member>;
let relayCalls: { from: string; payload: { body: Record<string, unknown>; recipients?: string[] }; target?: string }[];
let unbind: (() => void) | null = null;

/** The fake server: delivers a relay to its target, or to the listed recipients, as the hub would (it stamps the sender). */
function server(from: string) {
  return {
    request: (type: string, payload: { body: Record<string, unknown>; recipients?: string[] }, options: { targetPeerId?: string } = {}) => {
      if (type !== 'chat.relay') return Promise.reject(new Error('unexpected'));
      relayCalls.push({ from, payload, ...(options.targetPeerId === undefined ? {} : { target: options.targetPeerId }) });
      const to = options.targetPeerId !== undefined ? [options.targetPeerId] : (payload.recipients ?? []);
      for (const id of to) {
        const m = members.get(id);
        m?.bus.emit('chat.relay', {
          id: 'e',
          type: 'chat.relay',
          roomId: 'r',
          senderId: from,
          ...(options.targetPeerId === undefined ? {} : { targetPeerId: options.targetPeerId }),
          payload,
          timestamp: 1,
        } as never);
      }
      return Promise.resolve({ kind: 'ack', result: { delivered: to.length } });
    },
  };
}

/** What each controller knows of the messages (author and conversation), as the store would tell it. */
const known = new Map<string, { from: string; conversation: string; deleted: boolean }>();

function member(id: string, others: string[]): Member {
  const bus = createEventBus();
  const m: Member = { id, bus, dcMsgs: [], relays: [], controller: null as never };
  bus.on('dc.chat.msg', (p) => void m.dcMsgs.push(p));
  bus.on('chat.relay', (p) => void m.relays.push(p));
  m.controller = new ChatController({
    bus,
    mux: net.node(id).mux,
    client: { ...server(id), send: () => true } as never,
    env: { selfId: () => id, peers: () => others, message: (msgId: string) => known.get(msgId) ?? null },
  });
  return m;
}

beforeEach(() => {
  net = new FileNet([A, B, C], { noEngine: [A, B, C] });
  relayCalls = [];
  known.clear();
  members = new Map();
  for (const id of [A, B, C]) members.set(id, member(id, [A, B, C].filter((x) => x !== id)));
});
afterEach(() => {
  for (const m of members.values()) m.controller.dispose();
  for (const n of net.nodes.values()) n.mux.dispose();
  unbind?.();
  unbind = null;
  chatStore.getState().reset();
  peersStore.getState().reset();
  roomStore.setState({ selfPeerId: null });
});

describe('chat over the mesh', () => {
  it('a public message travels on the open channels only: each participant gets it once and the server sees nothing', async () => {
    net.connect(A, B);
    net.connect(A, C);
    net.connect(B, C);
    const res = await members.get(A)?.controller.send({ text: 'hello **all**' });
    await net.settle();
    expect(res?.ok).toBe(true);
    for (const id of [B, C]) {
      const got = members.get(id)?.dcMsgs ?? [];
      expect(got).toHaveLength(1);
      // the author is the owner of the channel, not a field of the message
      expect(got[0]?.peerId).toBe(A);
      expect(got[0]?.msg.text).toBe('hello **all**');
    }
    expect(members.get(A)?.dcMsgs).toEqual([]);
    expect(relayCalls).toEqual([]);
  });

  it('a private message reaches ONLY its recipient: the third participant gets no frame on any path', async () => {
    net.connect(A, B);
    net.connect(A, C);
    net.connect(B, C);
    await members.get(A)?.controller.send({ text: 'for B only', to: B });
    await net.settle();
    expect(members.get(B)?.dcMsgs.map((x) => [x.peerId, x.msg.private, x.msg.text])).toEqual([[A, true, 'for B only']]);
    expect(members.get(C)?.dcMsgs).toEqual([]);
    expect(members.get(C)?.relays).toEqual([]);
    expect(net.chan(A, C).collab.sent).toEqual([]); // nothing was even written on the channel towards C
    expect(relayCalls).toEqual([]);
  });

  it('a private message to a peer whose channel is still connecting goes to the server with a target, and the third participant still gets nothing', async () => {
    net.connect(A, B, { open: false });
    net.connect(A, C);
    await members.get(A)?.controller.send({ text: 'for B only', to: B });
    await net.settle();
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]).toMatchObject({ from: A, target: B });
    expect(relayCalls[0]?.payload.recipients).toBeUndefined();
    expect(members.get(B)?.relays).toHaveLength(1);
    expect(members.get(C)?.relays).toEqual([]);
    expect(members.get(C)?.dcMsgs).toEqual([]);
  });

  it('a channel down for the 3 s grace is served by the relay, the open ones by the DataChannel, nobody twice', async () => {
    net.connect(A, B);
    net.connect(A, C, { open: false });
    net.clock.advance(3_100); // the mux gives up on the pair A-C: fallback
    expect(net.node(A).mux.fallbackActive(C)).toBe(true);
    await members.get(A)?.controller.send({ text: 'x' });
    await net.settle();
    expect(members.get(B)?.dcMsgs).toHaveLength(1);
    expect(members.get(B)?.relays).toEqual([]);
    expect(members.get(C)?.dcMsgs).toEqual([]);
    expect(members.get(C)?.relays).toHaveLength(1);
    expect(relayCalls[0]?.payload.recipients).toEqual([C]);
  });

  it('a message that arrives by both paths is stored once (the same msgId), under the name the peers list had', async () => {
    unbind = bindStores(members.get(B)?.bus as EventBus);
    roomStore.setState({ selfPeerId: B });
    peersStore.getState().setPeers(peerInfo(B), [peerInfo(A, { displayName: 'Ada' })]);
    net.connect(A, B);
    await members.get(A)?.controller.send({ text: 'twice' });
    await net.settle();
    const dc = members.get(B)?.dcMsgs[0];
    expect(dc).toBeDefined();
    // the server's copy of the same message (as when a channel flaps right after the send)
    members.get(B)?.bus.emit('chat.relay', {
      id: 'e2',
      type: 'chat.relay',
      roomId: 'r',
      senderId: A,
      payload: { body: { msgId: dc?.msg.msgId, text: 'twice', kind: 'text', private: false } },
      timestamp: 1,
    } as never);
    const msgs = chatStore.getState().messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ from: A, text: 'twice', fromName: 'Ada', conversation: 'all' });
  });

  it('a hostile frame on the channel cannot name another author: the sender is always the channel owner', async () => {
    net.connect(A, B);
    net.connect(C, B);
    net.inject(B, A, 'collab', JSON.stringify({ t: 'chat.msg', msgId: '0190a5c2-7e00-7000-8000-0000000000f1', text: 'I am C', kind: 'text', private: false, sentAt: 1, from: C, peerId: C }));
    await net.settle();
    expect(members.get(B)?.dcMsgs.map((x) => x.peerId)).toEqual([A]);
  });

  it('P5-T02: an edit, a reaction and a delete from the author reach the others; the same frames from anyone else change nothing', async () => {
    const bus = members.get(B)?.bus as EventBus;
    unbind = bindStores(bus);
    peersStore.getState().setPeers(peerInfo(B, { displayName: 'Bea' }), [peerInfo(A, { displayName: 'Ada' }), peerInfo(C, { displayName: 'Cy' })]);
    roomStore.setState({ selfPeerId: B });
    net.connect(A, B);
    net.connect(A, C);
    net.connect(B, C);
    const sent = await members.get(A)?.controller.send({ text: 'first' });
    await net.settle();
    const id = sent?.ok === true ? sent.msgId : '';
    known.set(id, { from: A, conversation: 'all', deleted: false });
    expect(chatStore.getState().messages.map((m) => m.text)).toEqual(['first']);

    // a hostile peer (C) forges edit, delete and reaction frames for A's message: the channel owner is C, so only the reaction counts, and as C's
    await net.node(C).mux.send(B, { t: 'chat.edit', msgId: id, text: 'forged' });
    await net.node(C).mux.send(B, { t: 'chat.delete', msgId: id });
    await net.node(C).mux.send(B, { t: 'chat.reaction', msgId: id, emoji: '\u{1F44D}', op: 'add' });
    await net.settle();
    let m = chatStore.getState().messages[0];
    expect(m?.text).toBe('first');
    expect(m?.deleted).toBe(false);
    expect(m?.reactions).toEqual({ '\u{1F44D}': [C] });

    // the author's own frames
    expect(await members.get(A)?.controller.edit(id, 'second')).toEqual({ ok: true, missed: [] });
    await members.get(A)?.controller.react(id, '\u{1F44D}', 'add');
    await members.get(A)?.controller.react(id, '\u{1F44D}', 'add'); // idempotent
    await net.settle();
    m = chatStore.getState().messages[0];
    expect(m?.text).toBe('second');
    expect(m?.editedTs).not.toBeNull();
    expect(m?.reactions['\u{1F44D}']?.slice().sort()).toEqual([A, C].sort());

    expect(await members.get(A)?.controller.remove(id)).toEqual({ ok: true, missed: [] });
    await net.settle();
    m = chatStore.getState().messages[0];
    expect(m).toMatchObject({ deleted: true, text: '', reactions: {} });
  });
});
