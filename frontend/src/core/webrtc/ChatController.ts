/**
 * ChatController: the chat engine of the room (P5-T01). Pure TypeScript (no React, no stores).
 *
 * Outbound (02 section 5.8 / 7.2.1, fix 3):
 *  - a public message goes to the collab DataChannel of every other participant; those whose channel is not usable
 *    (`fallbackActive`: down for the mux's 3 s grace, or a send that is refused because the channel is not open) are
 *    served by ONE `chat.relay` with `recipients` (at most 64 per frame), so nobody gets the message twice. Every peer has its own
 *    path: the relay of the unusable ones starts at once and never waits for a send that is still draining on another channel;
 *  - a private message goes ONLY to the channel of its recipient, or, when that channel is not usable, to a
 *    `chat.relay` with `targetPeerId`. It is never broadcast and a third participant never sees it;
 *  - the message is shown at once (`chat.sent`); when no path accepted it, `chat.failed` marks it and `send` reports
 *    `undelivered`. Text is normalised with the rules of 02 section 2.7 before anything leaves the browser;
 *  - when #clavis is active the relay codec of the signaling client seals the body; this class never sees a key.
 *
 * Inbound: the mux has already validated each frame and stamped the sender with the owner of the channel; the controller
 * only forwards them as bus events (`dc.chat.*`), which `store/bindings.ts` turns into store actions. A message that
 * arrives by both paths carries the same `msgId` and is stored once.
 */
import type { EventBus } from '../events/EventBus';
import { uuidV7 } from '../signaling/codec';
import { normalizeText } from '../signaling/normalize';
import { codePointLength } from '../signaling/payloads';
import { ChatEmojiMaxLen, ChatRecipientsMax, ChatTextMaxLen, type ChatBody } from '../signaling/protocol.gen';
import type { SignalingClient } from '../signaling/SignalingClient';
import type { CollabMessage, DataChannelMux } from './DataChannelMux';
import { isGifCdnUrl } from './gifUrl';

export interface ChatEnv {
  /** The local peer id (`null` outside a room). */
  selfId(): string | null;
  /** The OTHER participants of the room. */
  peers(): readonly string[];
  /** What the store knows of a message (author and conversation: `all`, `ai` or the peer id of a private one); `null` when unknown. */
  message(msgId: string): { from: string; conversation: string; deleted: boolean } | null;
}

export interface ChatOptions {
  bus: EventBus;
  mux: Pick<DataChannelMux, 'on' | 'send' | 'fallbackActive' | 'isOpen'>;
  client: Pick<SignalingClient, 'request' | 'send'>;
  env: ChatEnv;
  now?: () => number;
  /** Test seam: the id of the next message. */
  newMsgId?: (now: number) => string;
}

export interface ChatSendInput {
  text: string;
  /** peerId of the recipient of a private message; omitted for the room. */
  to?: string;
  /** msgId of the message this one answers. */
  replyTo?: string;
  /** Sends a GIF (`kind: "gif"`; `text` is its caption). Only a URL of the GIF CDN allow-list is accepted. */
  gifUrl?: string;
}

export type ChatSendFailure = 'not_in_room' | 'empty' | 'too_long' | 'invalid' | 'peer_not_found' | 'undelivered';

export type ChatSendResult =
  | {
      ok: true;
      msgId: string;
      /** Recipients that the message could not reach by either path (the others got it). */
      missed: string[];
    }
  | { ok: false; code: ChatSendFailure; msgId?: string };

export type ChatActionFailure = 'not_in_room' | 'not_found' | 'not_own' | 'deleted' | 'empty' | 'too_long' | 'invalid' | 'not_sent';

/** Edit, delete, reaction and room emoji: the local change is applied at once; `missed` are the recipients whose channel was not open. */
export type ChatActionResult = { ok: true; missed: string[] } | { ok: false; code: ChatActionFailure };

function randomBytes10(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(10));
}

export class ChatController {
  private readonly offs: (() => void)[] = [];
  private disposed = false;

  constructor(private readonly o: ChatOptions) {
    const { bus, mux } = o;
    // The sender is the peer that owns the channel (the mux stamps it); the controller never looks at the payload for it.
    this.offs.push(
      mux.on('chat.msg', (peerId, msg) => {
        if (this.disposed || peerId === o.env.selfId()) return;
        bus.emit('dc.chat.msg', { peerId, msg, encrypted: false });
      }),
      mux.on('chat.edit', (peerId, edit) => {
        if (this.disposed || peerId === o.env.selfId()) return;
        bus.emit('dc.chat.edit', { peerId, edit });
      }),
      mux.on('chat.delete', (peerId, del) => {
        if (this.disposed || peerId === o.env.selfId()) return;
        bus.emit('dc.chat.delete', { peerId, del });
      }),
      mux.on('chat.reaction', (peerId, reaction) => {
        if (this.disposed || peerId === o.env.selfId()) return;
        bus.emit('dc.chat.reaction', { peerId, reaction });
      }),
    );
  }

  /** Never rejects. */
  async send(input: ChatSendInput): Promise<ChatSendResult> {
    const o = this.o;
    const self = o.env.selfId();
    if (this.disposed || self === null) return { ok: false, code: 'not_in_room' };
    const text = normalizeText(input.text, { min: 1, max: ChatTextMaxLen, multiline: true });
    if (text === null) {
      if (input.text.trim() === '') return { ok: false, code: 'empty' };
      return { ok: false, code: codePointLength(input.text) > ChatTextMaxLen ? 'too_long' : 'invalid' };
    }
    if (input.gifUrl !== undefined && !isGifCdnUrl(input.gifUrl)) return { ok: false, code: 'invalid' };
    const everyone = o.env.peers().filter((id) => id !== self);
    const to = input.to;
    if (to !== undefined && !everyone.includes(to)) return { ok: false, code: 'peer_not_found' };
    const recipients = to === undefined ? everyone : [to];

    const now = (o.now ?? Date.now)();
    const msgId = (o.newMsgId ?? ((ms: number) => uuidV7(ms, randomBytes10())))(now);
    const msg: CollabMessage<'chat.msg'> = { t: 'chat.msg', msgId, text, kind: input.gifUrl === undefined ? 'text' : 'gif', private: to !== undefined, sentAt: now };
    if (input.replyTo !== undefined) msg.replyTo = input.replyTo;
    if (input.gifUrl !== undefined) msg.gifUrl = input.gifUrl;

    // shown at once; a total failure is marked below
    o.bus.emit('chat.sent', to === undefined ? { msg } : { msg, to });
    if (recipients.length === 0) return { ok: true, msgId, missed: [] };

    const body: ChatBody = { msgId, text, kind: msg.kind, private: to !== undefined };
    if (input.replyTo !== undefined) body.replyTo = input.replyTo;
    if (input.gifUrl !== undefined) body.gifUrl = input.gifUrl;
    const reached = new Set<string>();
    const relay = async (peers: string[]): Promise<void> => {
      if (this.closed || peers.length === 0) return;
      if (to !== undefined) {
        if (await this.relayTo(body, to)) reached.add(to);
        return;
      }
      for (let i = 0; i < peers.length; i += ChatRecipientsMax) {
        const group = peers.slice(i, i + ChatRecipientsMax);
        // the ack only counts members; with a partial delivery we cannot tell who missed it, so a positive count marks the group as reached
        if (await this.relayTo(body, undefined, group)) for (const id of group) reached.add(id);
      }
    };

    // Each peer has its own path and none waits for another. A channel that is not usable NOW (down for its grace, still connecting,
    // closed) goes to the server at once; an open one is tried, and only if that send fails (a stalled or full channel can take up to
    // the mux's stall timeout to say so) does that peer alone follow to the server. The result waits for every path, the relay does not.
    const open = recipients.filter((id) => !o.mux.fallbackActive(id) && o.mux.isOpen(id));
    const tasks: Promise<void>[] = [relay(recipients.filter((id) => !open.includes(id)))];
    for (const peerId of open) {
      tasks.push(
        o.mux.send(peerId, msg).then(
          () => {
            reached.add(peerId);
          },
          () => relay([peerId]), // refused, stalled or full: the server carries it for this peer
        ),
      );
    }
    await Promise.all(tasks);
    if (this.closed) return { ok: true, msgId, missed: [] };
    const missed = recipients.filter((id) => !reached.has(id));
    if (reached.size === 0) {
      o.bus.emit('chat.failed', { msgId });
      return { ok: false, code: 'undelivered', msgId };
    }
    return { ok: true, msgId, missed };
  }

  /**
   * Replaces the text of an OWN message. Authorship is read from the store through `env.message`; a receiver checks it again against the
   * owner of the channel. There is no server relay for these frames (02 section 7.2.1): a peer whose collab channel is not open misses them.
   */
  edit(msgId: string, text: string): Promise<ChatActionResult> {
    const known = this.own(msgId);
    if (!('m' in known)) return Promise.resolve(known);
    const clean = normalizeText(text, { min: 1, max: ChatTextMaxLen, multiline: true });
    if (clean === null) {
      if (text.trim() === '') return Promise.resolve({ ok: false, code: 'empty' });
      return Promise.resolve({ ok: false, code: codePointLength(text) > ChatTextMaxLen ? 'too_long' : 'invalid' });
    }
    this.o.bus.emit('chat.edited', { msgId, text: clean });
    return this.fanOut(known.audience, { t: 'chat.edit', msgId, text: clean });
  }

  /** Deletes an OWN message (every copy becomes a tombstone). */
  remove(msgId: string): Promise<ChatActionResult> {
    const known = this.own(msgId);
    if (!('m' in known)) return Promise.resolve(known);
    this.o.bus.emit('chat.removed', { msgId });
    return this.fanOut(known.audience, { t: 'chat.delete', msgId });
  }

  /** Adds or removes the reaction of the local user (idempotent: the same call twice leaves the same state, on every receiver). */
  react(msgId: string, emoji: string, op: 'add' | 'remove'): Promise<ChatActionResult> {
    const self = this.o.env.selfId();
    if (this.disposed || self === null) return Promise.resolve({ ok: false, code: 'not_in_room' });
    const m = this.o.env.message(msgId);
    if (m === null || m.conversation === 'ai') return Promise.resolve({ ok: false, code: 'not_found' });
    if (m.deleted) return Promise.resolve({ ok: false, code: 'deleted' });
    const clean = normalizeText(emoji, { min: 1, max: ChatEmojiMaxLen });
    if (clean === null) return Promise.resolve({ ok: false, code: 'invalid' });
    this.o.bus.emit('chat.reacted', { msgId, emoji: clean, op });
    return this.fanOut(this.audience(m.conversation), { t: 'chat.reaction', msgId, emoji: clean, op });
  }

  /** A floating reaction for the whole room. The server pushes it back to everybody (the sender included), so nothing is shown from here. */
  roomEmoji(emoji: string): ChatActionResult {
    if (this.disposed || this.o.env.selfId() === null) return { ok: false, code: 'not_in_room' };
    const clean = normalizeText(emoji, { min: 1, max: ChatEmojiMaxLen });
    if (clean === null) return { ok: false, code: 'invalid' };
    return this.o.client.send('chat.room_emoji', { emoji: clean }) ? { ok: true, missed: [] } : { ok: false, code: 'not_sent' };
  }

  private audience(conversation: string): string[] {
    const self = this.o.env.selfId();
    const everyone = this.o.env.peers().filter((id) => id !== self);
    if (conversation === 'all') return everyone;
    return everyone.includes(conversation) ? [conversation] : [];
  }

  private own(msgId: string): { ok: false; code: ChatActionFailure } | { m: true; audience: string[] } {
    const self = this.o.env.selfId();
    if (this.disposed || self === null) return { ok: false, code: 'not_in_room' };
    const m = this.o.env.message(msgId);
    if (m === null || m.conversation === 'ai') return { ok: false, code: 'not_found' };
    if (m.from !== self) return { ok: false, code: 'not_own' };
    if (m.deleted) return { ok: false, code: 'deleted' };
    return { m: true, audience: this.audience(m.conversation) };
  }

  private async fanOut(audience: string[], msg: CollabMessage): Promise<ChatActionResult> {
    const missed: string[] = [];
    await Promise.all(
      audience.map(async (peerId) => {
        if (this.o.mux.fallbackActive(peerId) || !this.o.mux.isOpen(peerId)) {
          missed.push(peerId);
          return;
        }
        try {
          await this.o.mux.send(peerId, msg);
        } catch {
          missed.push(peerId);
        }
      }),
    );
    return { ok: true, missed };
  }

  private async relayTo(body: ChatBody, target?: string, recipients?: string[]): Promise<boolean> {
    try {
      const payload = recipients === undefined ? { body } : { body, recipients };
      const r = await this.o.client.request('chat.relay', payload, target === undefined ? {} : { targetPeerId: target });
      if (r.kind !== 'ack') return false;
      const delivered = r.result?.delivered;
      return delivered === undefined || delivered > 0;
    } catch {
      return false; // refused, rate limited, timed out or not connected: the caller counts the recipients as not reached
    }
  }

  /** Read through a getter: the flag changes during the awaits above, which flow analysis cannot see. */
  private get closed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
  }
}
