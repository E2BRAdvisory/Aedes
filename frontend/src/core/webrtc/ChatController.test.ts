import { describe, expect, it, vi } from 'vitest';

import { createEventBus, type CoreEvents } from '../events/EventBus';
import { SignalingRequestError } from '../signaling/ack';
import { ChatRecipientsMax, ChatTextMaxLen } from '../signaling/protocol.gen';
import { ChatController, type ChatSendResult } from './ChatController';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const CARA = '0190a5c2-7e00-7000-8000-00000000f003';
const DAN = '0190a5c2-7e00-7000-8000-00000000f004';
const MSG = '0190a5c2-7e00-7000-8000-0000000000aa';

type Handler = (peerId: string, msg: never) => void;

class FakeMux {
  open = new Set<string>();
  fallback = new Set<string>();
  stalled = new Set<string>();
  /** Open channels whose send is still waiting for the buffer: the promise settles when the test says so. */
  hungNext = new Set<string>();
  hung = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  sent: { peerId: string; msg: Record<string, unknown> }[] = [];
  private handlers = new Map<string, Set<Handler>>();
  on = ((t: string, fn: Handler) => {
    let set = this.handlers.get(t);
    if (set === undefined) this.handlers.set(t, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }) as never;
  fallbackActive = (peerId: string): boolean => this.fallback.has(peerId);
  isOpen = (peerId: string): boolean => this.open.has(peerId);
  /** Like the real mux: a channel that is not open rejects. */
  send = ((peerId: string, msg: Record<string, unknown>) => {
    if (!this.open.has(peerId) || this.stalled.has(peerId)) return Promise.reject(new Error('not_open'));
    if (this.hung.has(peerId) || this.hungNext.has(peerId)) {
      this.hungNext.delete(peerId);
      return new Promise<void>((resolve, reject) => {
        this.hung.set(peerId, { resolve: () => { this.sent.push({ peerId, msg }); resolve(); }, reject });
      });
    }
    this.sent.push({ peerId, msg });
    return Promise.resolve();
  }) as never;
  get listeners(): number {
    let n = 0;
    for (const s of this.handlers.values()) n += s.size;
    return n;
  }
  deliver(t: string, peerId: string, msg: Record<string, unknown>): void {
    for (const h of [...(this.handlers.get(t) ?? [])]) h(peerId, { t, ...msg } as never);
  }
}

interface Relay {
  payload: { body: Record<string, unknown>; recipients?: string[] };
  options: { targetPeerId?: string };
}

function rig(peers: string[] = [BOB, CARA], open: string[] = peers) {
  const bus = createEventBus();
  const mux = new FakeMux();
  for (const p of open) mux.open.add(p);
  const record = <K extends keyof CoreEvents>(type: K): CoreEvents[K][] => {
    const list: CoreEvents[K][] = [];
    bus.on(type, (p) => void list.push(p));
    return list;
  };
  const sent = record('chat.sent');
  const failed = record('chat.failed');
  const relays: Relay[] = [];
  const env = { self: SELF as string | null, peers, messages: new Map<string, { from: string; conversation: string; deleted: boolean }>() };
  const events: { type: string; payload: unknown }[] = [];
  const sendEvent = vi.fn((type: string, payload: unknown) => {
    events.push({ type, payload });
    return true;
  });
  const answer: { value: () => Promise<unknown> } = { value: () => Promise.resolve({ kind: 'ack', result: { delivered: 1 } }) };
  const request = vi.fn((type: string, payload: Relay['payload'], options: Relay['options'] = {}) => {
    if (type === 'chat.relay') relays.push({ payload, options });
    return answer.value();
  });
  const controller = new ChatController({
    bus,
    mux: mux as never,
    client: { request, send: sendEvent } as never,
    env: { selfId: () => env.self, peers: () => env.peers, message: (id: string) => env.messages.get(id) ?? null },
    now: () => 1_700_000_000_000,
    newMsgId: () => MSG,
  });
  return { bus, mux, controller, sent, failed, relays, request, env, answer, record, events, sendEvent };
}

const ok = (r: ChatSendResult) => {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r;
};

describe('ChatController: public messages', () => {
  it('goes to the open channel of every participant and to nobody through the server', async () => {
    const r = rig();
    const res = ok(await r.controller.send({ text: 'hello' }));
    expect(res).toEqual({ ok: true, msgId: MSG, missed: [] });
    expect(r.mux.sent.map((s) => s.peerId)).toEqual([BOB, CARA]);
    expect(r.mux.sent[0]?.msg).toEqual({ t: 'chat.msg', msgId: MSG, text: 'hello', kind: 'text', private: false, sentAt: 1_700_000_000_000 });
    expect(r.relays).toEqual([]);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toEqual({ msg: r.mux.sent[0]?.msg });
    expect(r.failed).toEqual([]);
  });

  it('serves the peers whose channel is not usable with ONE relay that lists only them', async () => {
    const r = rig([BOB, CARA, DAN], [BOB]);
    r.mux.fallback.add(CARA); // down for its grace: no attempt at all
    const res = ok(await r.controller.send({ text: 'hi all' }));
    expect(res.missed).toEqual([]);
    expect(r.mux.sent.map((s) => s.peerId)).toEqual([BOB]);
    expect(r.relays).toHaveLength(1);
    expect(r.relays[0]?.options).toEqual({});
    expect(r.relays[0]?.payload.recipients).toEqual([CARA, DAN]);
    expect(r.relays[0]?.payload.body).toEqual({ msgId: MSG, text: 'hi all', kind: 'text', private: false });
  });

  it('a send the channel refuses (stalled, full) falls back to the relay for that peer only', async () => {
    const r = rig();
    r.mux.stalled.add(CARA);
    ok(await r.controller.send({ text: 'x' }));
    expect(r.mux.sent.map((s) => s.peerId)).toEqual([BOB]);
    expect(r.relays[0]?.payload.recipients).toEqual([CARA]);
  });

  it('a stalled channel does not hold the others back: the closed peer is relayed at once, the stalled one follows only when its send fails', async () => {
    const r = rig([BOB, CARA, DAN], [BOB, CARA]); // DAN: closed
    r.mux.hungNext.add(CARA); // open but the buffer does not drain
    let done = false;
    const pending = r.controller.send({ text: 'x' }).then((res) => {
      done = true;
      return res;
    });
    await vi.waitFor(() => {
      expect(r.relays).toHaveLength(1);
    });
    expect(r.relays[0]?.payload.recipients).toEqual([DAN]); // no wait for CARA's 30 s
    expect(done).toBe(false);
    expect(r.mux.sent.map((s) => s.peerId)).toEqual([BOB]);
    r.mux.hung.get(CARA)?.reject(new Error('stalled'));
    const res = ok(await pending);
    expect(r.relays.map((x) => x.payload.recipients)).toEqual([[DAN], [CARA]]);
    expect(res.missed).toEqual([]);
  });

  it('a stalled channel that finally drains is not followed by a relay (no second copy)', async () => {
    const r = rig([BOB, CARA], [BOB, CARA]);
    r.mux.hungNext.add(CARA);
    const pending = r.controller.send({ text: 'x' });
    await Promise.resolve();
    r.mux.hung.get(CARA)?.resolve();
    ok(await pending);
    expect(r.relays).toEqual([]);
    expect(r.mux.sent.map((s) => s.peerId).sort()).toEqual([BOB, CARA].sort());
  });

  it('a private message to a stalled channel falls back to a targeted relay only when the send fails', async () => {
    const r = rig([BOB, CARA], [BOB, CARA]);
    r.mux.hungNext.add(BOB);
    const pending = r.controller.send({ text: 'psst', to: BOB });
    await Promise.resolve();
    expect(r.relays).toEqual([]);
    r.mux.hung.get(BOB)?.reject(new Error('stalled'));
    ok(await pending);
    expect(r.relays).toHaveLength(1);
    expect(r.relays[0]?.options).toEqual({ targetPeerId: BOB });
  });

  it('the relay recipients are cut into groups of at most ' + String(ChatRecipientsMax), async () => {
    const many = Array.from({ length: ChatRecipientsMax + 6 }, (_, i) => `0190a5c2-7e00-7000-8000-${String(100 + i).padStart(12, '0')}`);
    const r = rig(many, []);
    ok(await r.controller.send({ text: 'x' }));
    expect(r.relays.map((x) => x.payload.recipients?.length)).toEqual([ChatRecipientsMax, 6]);
    expect(new Set(r.relays.flatMap((x) => x.payload.recipients ?? [])).size).toBe(many.length);
  });

  it('alone in the room the message is shown and nothing is sent', async () => {
    const r = rig([]);
    expect(ok(await r.controller.send({ text: 'note to self' })).missed).toEqual([]);
    expect(r.sent).toHaveLength(1);
    expect(r.mux.sent).toEqual([]);
    expect(r.request).not.toHaveBeenCalled();
  });

  it('answers a message: replyTo travels on both paths', async () => {
    const r = rig([BOB, CARA], [BOB]);
    ok(await r.controller.send({ text: 'yes', replyTo: '0190a5c2-7e00-7000-8000-0000000000bb' }));
    expect(r.mux.sent[0]?.msg['replyTo']).toBe('0190a5c2-7e00-7000-8000-0000000000bb');
    expect(r.relays[0]?.payload.body['replyTo']).toBe('0190a5c2-7e00-7000-8000-0000000000bb');
  });
});

describe('ChatController: private messages', () => {
  it('go to the recipient channel only: a third participant never gets the frame', async () => {
    const r = rig();
    ok(await r.controller.send({ text: 'psst', to: BOB }));
    expect(r.mux.sent).toHaveLength(1);
    expect(r.mux.sent[0]?.peerId).toBe(BOB);
    expect(r.mux.sent[0]?.msg['private']).toBe(true);
    expect(r.relays).toEqual([]);
    expect(r.sent[0]).toMatchObject({ to: BOB, msg: { private: true } });
  });

  it('use a TARGETED relay (no recipients list) when the channel is not usable; the others get nothing', async () => {
    const r = rig([BOB, CARA], [CARA]);
    ok(await r.controller.send({ text: 'psst', to: BOB }));
    expect(r.mux.sent).toEqual([]);
    expect(r.relays).toHaveLength(1);
    expect(r.relays[0]?.options).toEqual({ targetPeerId: BOB });
    expect(r.relays[0]?.payload.recipients).toBeUndefined();
    expect(r.relays[0]?.payload.body['private']).toBe(true);
  });

  it('are refused for a peer that is not in the room, and for yourself', async () => {
    const r = rig();
    expect(await r.controller.send({ text: 'x', to: DAN })).toEqual({ ok: false, code: 'peer_not_found' });
    expect(await r.controller.send({ text: 'x', to: SELF })).toEqual({ ok: false, code: 'peer_not_found' });
    expect(r.sent).toEqual([]);
    expect(r.mux.sent).toEqual([]);
    expect(r.request).not.toHaveBeenCalled();
  });
});

describe('ChatController: text rules', () => {
  it('normalises like the server (NFC, controls and bidi marks removed, trimmed) before anything leaves', async () => {
    const r = rig();
    ok(await r.controller.send({ text: '  Cafe\u{301}\u{202e}\u{0} \n' }));
    expect(r.mux.sent[0]?.msg['text']).toBe('Caf\u{e9}');
  });

  it('keeps line breaks of a multi-line message', async () => {
    const r = rig();
    ok(await r.controller.send({ text: 'a\nb' }));
    expect(r.mux.sent[0]?.msg['text']).toBe('a\nb');
  });

  it.each([
    ['', 'empty'],
    ['   \n ', 'empty'],
    ['x'.repeat(ChatTextMaxLen + 1), 'too_long'],
    ['a\u{d800}b', 'invalid'],
  ] as const)('refuses %j as %s and sends nothing', async (text, code) => {
    const r = rig();
    expect(await r.controller.send({ text })).toEqual({ ok: false, code });
    expect(r.sent).toEqual([]);
    expect(r.mux.sent).toEqual([]);
  });

  it('a text of invisible characters only is refused', async () => {
    const r = rig();
    expect((await r.controller.send({ text: '\u{200b}\u{200b}' })).ok).toBe(false);
    expect(r.sent).toEqual([]);
  });

  it('accepts exactly ' + String(ChatTextMaxLen) + ' code points, astral ones counted once', async () => {
    const r = rig();
    ok(await r.controller.send({ text: '\u{1F600}'.repeat(ChatTextMaxLen) }));
    expect(r.mux.sent).toHaveLength(2);
  });
});

describe('ChatController: failures', () => {
  it('no path accepted it: the message is marked failed and send says so', async () => {
    const r = rig([BOB], []);
    r.answer.value = () => Promise.reject(new SignalingRequestError('client.disconnected', 'x'));
    expect(await r.controller.send({ text: 'x' })).toEqual({ ok: false, code: 'undelivered', msgId: MSG });
    expect(r.sent).toHaveLength(1);
    expect(r.failed).toEqual([{ msgId: MSG }]);
  });

  it('a relay that reached nobody counts as failed (the target is gone)', async () => {
    const r = rig([BOB], []);
    r.answer.value = () => Promise.resolve({ kind: 'ack', result: { delivered: 0 } });
    expect(await r.controller.send({ text: 'x', to: BOB })).toMatchObject({ ok: false, code: 'undelivered' });
    expect(r.failed).toHaveLength(1);
  });

  it('a partial delivery is a success that names who missed it, and is not marked failed', async () => {
    const r = rig([BOB, CARA], [BOB]);
    r.answer.value = () => Promise.reject(new SignalingRequestError('rate.limited', 'slow down'));
    expect(await r.controller.send({ text: 'x' })).toEqual({ ok: true, msgId: MSG, missed: [CARA] });
    expect(r.failed).toEqual([]);
  });

  it('refuses outside a room', async () => {
    const r = rig();
    r.env.self = null;
    expect(await r.controller.send({ text: 'x' })).toEqual({ ok: false, code: 'not_in_room' });
    expect(r.sent).toEqual([]);
  });
});

describe('ChatController: inbound', () => {
  it('forwards the four kinds with the owner of the channel as the sender, never a field of the payload', () => {
    const r = rig();
    const msgs = r.record('dc.chat.msg');
    const edits = r.record('dc.chat.edit');
    const dels = r.record('dc.chat.delete');
    const reactions = r.record('dc.chat.reaction');
    r.mux.deliver('chat.msg', BOB, { msgId: MSG, text: 'hi', kind: 'text', private: false, sentAt: 1, from: CARA, peerId: CARA });
    r.mux.deliver('chat.edit', BOB, { msgId: MSG, text: 'hi!' });
    r.mux.deliver('chat.delete', CARA, { msgId: MSG });
    r.mux.deliver('chat.reaction', CARA, { msgId: MSG, emoji: '\u{1F44D}', op: 'add' });
    expect(msgs.map((m) => [m.peerId, m.encrypted])).toEqual([[BOB, false]]);
    expect(edits.map((m) => m.peerId)).toEqual([BOB]);
    expect(dels.map((m) => m.peerId)).toEqual([CARA]);
    expect(reactions.map((m) => m.peerId)).toEqual([CARA]);
  });

  it('ignores frames stamped with the own id', () => {
    const r = rig();
    const msgs = r.record('dc.chat.msg');
    r.mux.deliver('chat.msg', SELF, { msgId: MSG, text: 'echo', kind: 'text', private: false, sentAt: 1 });
    expect(msgs).toEqual([]);
  });

  it('dispose releases every listener and silences send', async () => {
    const r = rig();
    const msgs = r.record('dc.chat.msg');
    expect(r.mux.listeners).toBe(4);
    r.controller.dispose();
    r.controller.dispose();
    expect(r.mux.listeners).toBe(0);
    r.mux.deliver('chat.msg', BOB, { msgId: MSG, text: 'late', kind: 'text', private: false, sentAt: 1 });
    expect(msgs).toEqual([]);
    expect(await r.controller.send({ text: 'x' })).toEqual({ ok: false, code: 'not_in_room' });
  });
});

describe('ChatController: edit, delete, reactions, room emoji (P5-T02)', () => {
  const OWN = '0190a5c2-7e00-7000-8000-0000000000b1';
  const THEIRS = '0190a5c2-7e00-7000-8000-0000000000b2';
  const PRIV = '0190a5c2-7e00-7000-8000-0000000000b3';
  const seed = (r: ReturnType<typeof rig>) => {
    r.env.messages.set(OWN, { from: SELF, conversation: 'all', deleted: false });
    r.env.messages.set(THEIRS, { from: BOB, conversation: 'all', deleted: false });
    r.env.messages.set(PRIV, { from: SELF, conversation: BOB, deleted: false });
  };

  it('edits an own message: local event first, then the open channels of the room', async () => {
    const r = rig();
    seed(r);
    const edited = r.record('chat.edited');
    expect(await r.controller.edit(OWN, '  better  ')).toEqual({ ok: true, missed: [] });
    expect(edited).toEqual([{ msgId: OWN, text: 'better' }]);
    expect(r.mux.sent.map((s) => [s.peerId, s.msg])).toEqual([
      [BOB, { t: 'chat.edit', msgId: OWN, text: 'better' }],
      [CARA, { t: 'chat.edit', msgId: OWN, text: 'better' }],
    ]);
  });

  it('never edits or deletes the message of another peer, nor a deleted or unknown one', async () => {
    const r = rig();
    seed(r);
    r.env.messages.set('gone', { from: SELF, conversation: 'all', deleted: true });
    const edited = r.record('chat.edited');
    const removed = r.record('chat.removed');
    expect(await r.controller.edit(THEIRS, 'mine now')).toEqual({ ok: false, code: 'not_own' });
    expect(await r.controller.remove(THEIRS)).toEqual({ ok: false, code: 'not_own' });
    expect(await r.controller.edit('gone', 'x')).toEqual({ ok: false, code: 'deleted' });
    expect(await r.controller.remove('nope')).toEqual({ ok: false, code: 'not_found' });
    expect(edited).toEqual([]);
    expect(removed).toEqual([]);
    expect(r.mux.sent).toEqual([]);
  });

  it('refuses an empty or over-long edit before anything changes', async () => {
    const r = rig();
    seed(r);
    expect(await r.controller.edit(OWN, '   ')).toEqual({ ok: false, code: 'empty' });
    expect(await r.controller.edit(OWN, 'x'.repeat(ChatTextMaxLen + 1))).toEqual({ ok: false, code: 'too_long' });
    expect(r.mux.sent).toEqual([]);
  });

  it('a private message edit or delete goes only to its recipient', async () => {
    const r = rig();
    seed(r);
    await r.controller.edit(PRIV, 'psst');
    await r.controller.remove(PRIV);
    expect(r.mux.sent.map((s) => [s.peerId, s.msg['t']])).toEqual([
      [BOB, 'chat.edit'],
      [BOB, 'chat.delete'],
    ]);
  });

  it('lists the peers whose channel is not open instead of pretending', async () => {
    const r = rig([BOB, CARA], [BOB]);
    seed(r);
    const removed = r.record('chat.removed');
    expect(await r.controller.remove(OWN)).toEqual({ ok: true, missed: [CARA] });
    expect(removed).toEqual([{ msgId: OWN }]);
  });

  it('reactions: any visible message, normalised emoji, add and remove frames', async () => {
    const r = rig();
    seed(r);
    const reacted = r.record('chat.reacted');
    await r.controller.react(THEIRS, '\u{1F44D}', 'add');
    await r.controller.react(THEIRS, '\u{1F44D}', 'remove');
    expect(reacted.map((e) => e.op)).toEqual(['add', 'remove']);
    expect(r.mux.sent.filter((s) => s.peerId === CARA).map((s) => s.msg)).toEqual([
      { t: 'chat.reaction', msgId: THEIRS, emoji: '\u{1F44D}', op: 'add' },
      { t: 'chat.reaction', msgId: THEIRS, emoji: '\u{1F44D}', op: 'remove' },
    ]);
    expect(await r.controller.react('nope', '\u{1F44D}', 'add')).toEqual({ ok: false, code: 'not_found' });
    expect(await r.controller.react(THEIRS, '', 'add')).toEqual({ ok: false, code: 'invalid' });
  });

  it('a room emoji is one event to the server and nothing local', () => {
    const r = rig();
    expect(r.controller.roomEmoji('\u{1F389}')).toEqual({ ok: true, missed: [] });
    expect(r.events).toEqual([{ type: 'chat.room_emoji', payload: { emoji: '\u{1F389}' } }]);
    r.sendEvent.mockReturnValueOnce(false);
    expect(r.controller.roomEmoji('\u{1F389}')).toEqual({ ok: false, code: 'not_sent' });
    r.env.self = null;
    expect(r.controller.roomEmoji('\u{1F389}')).toEqual({ ok: false, code: 'not_in_room' });
  });

  it('after dispose every action is refused', async () => {
    const r = rig();
    seed(r);
    r.controller.dispose();
    expect(await r.controller.edit(OWN, 'x')).toEqual({ ok: false, code: 'not_in_room' });
    expect(await r.controller.react(THEIRS, '\u{1F44D}', 'add')).toEqual({ ok: false, code: 'not_in_room' });
    expect(r.controller.roomEmoji('\u{1F389}')).toEqual({ ok: false, code: 'not_in_room' });
  });
});

describe('ChatController: GIFs (P5-T03)', () => {
  const GIF = 'https://static.klipy.com/a/b.gif';

  it('sends kind "gif" with the URL on the channel and over the relay body', async () => {
    const r = rig([BOB, CARA], [BOB]);
    ok(await r.controller.send({ text: 'cat', gifUrl: GIF }));
    expect(r.mux.sent[0]?.msg).toMatchObject({ t: 'chat.msg', kind: 'gif', gifUrl: GIF, text: 'cat' });
    expect(r.relays[0]?.payload.body).toMatchObject({ kind: 'gif', gifUrl: GIF });
    expect(r.sent[0]?.msg).toMatchObject({ kind: 'gif', gifUrl: GIF });
  });

  it('refuses a URL outside the CDN allow-list without sending anything', async () => {
    const r = rig();
    expect(await r.controller.send({ text: 'x', gifUrl: 'https://evil.example/x.gif' })).toEqual({ ok: false, code: 'invalid' });
    expect(r.mux.sent).toEqual([]);
    expect(r.sent).toEqual([]);
  });
});