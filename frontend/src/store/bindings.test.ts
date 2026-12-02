import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { aiStore } from './aiStore';
import { bindStores } from './bindings';
import { chatStore } from './chatStore';
import { collabStore } from './collabStore';
import { mediaStore } from './mediaStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { settingsStore } from './settingsStore';
import { joined, peerInfo, poll, srv, welcome } from './testing';
import { uiStore } from './uiStore';

let bus: EventBus;
let unbind: () => void;
let clock = 1_000;

function resetAll(): void {
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null, clockOffsetMs: 0 });
  peersStore.getState().reset();
  chatStore.getState().reset();
  collabStore.getState().reset();
  mediaStore.getState().reset();
  aiStore.getState().resetRoom();
  uiStore.getState().resetRoom();
  settingsStore.getState().resetAll();
}

const join = (roomId: string, peers = ['p1'], over = {}): void => {
  bus.emit('room.joined', srv('room.joined', joined(roomId, peerInfo('me'), peers.map((p) => peerInfo(p)), over)));
};

beforeEach(() => {
  resetAll();
  clock = 1_000;
  bus = createEventBus();
  unbind = bindStores(bus, { now: () => clock });
});
afterEach(() => {
  unbind();
});

describe('bindStores lifecycle', () => {
  it('is idempotent per bus and fully removable', () => {
    const count = bus.listenerCount();
    expect(count).toBeGreaterThan(30);
    expect(bindStores(bus)).toBe(unbind);
    expect(bus.listenerCount()).toBe(count);
    unbind();
    unbind();
    expect(bus.listenerCount()).toBe(0);
    join('r1');
    expect(roomStore.getState().roomId).toBeNull();
    // rebinding after unbind works and does not double up
    unbind = bindStores(bus, { now: () => clock });
    expect(bus.listenerCount()).toBe(count);
    join('r1');
    expect(roomStore.getState().roomId).toBe('r1');
  });

  it('stops persisting device selections after unbind', () => {
    unbind();
    mediaStore.getState().select({ mic: 'x' });
    expect(settingsStore.getState().devices.mic).toBeNull();
  });
});

describe('session and room', () => {
  it('stores serverInfo from session.welcome and the clock offset', () => {
    bus.emit('session.welcome', srv('session.welcome', welcome({ serverTime: 5_000, peerId: 'self' })));
    const r = roomStore.getState();
    expect(r.selfPeerId).toBe('self');
    expect(r.clockOffsetMs).toBe(4_000);
    expect(r.serverInfo?.features.lobby).toBe(true);
  });

  it('applies the room.joined snapshot to every slice', () => {
    join('r1', ['p1', 'p2'], {
      polls: [poll('x')],
      wb: { version: 4, objectCount: 2, locked: true, participantNames: false, open: true, bgColor: '#112233' },
      player: { url: 'https://youtu.be/1', openedBy: 'p1', openedAt: 1 },
      captions: { active: true, language: 'it', engine: 'webspeech', requestedBy: 'p1' },
      annotations: { disabled: ['p2'], shapes: [], texts: [] },
      room: { locked: true, joinLocked: false, lobbyEnabled: true, maxParticipants: 4, createdAt: 1, hostId: 'p1' },
    });
    expect(roomStore.getState()).toMatchObject({
      roomId: 'r1', connection: 'joined', locked: true, lobbyEnabled: true, hostId: 'p1', maxParticipants: 4, selfPeerId: 'me',
    });
    expect([...peersStore.getState().peers.keys()]).toEqual(['p1', 'p2']);
    const c = collabStore.getState();
    expect(c.polls).toHaveLength(1);
    expect(c.whiteboard).toMatchObject({ open: true, locked: true, version: 4, bg: '#112233' });
    expect(c.player).toMatchObject({ open: true, kind: 'youtube' });
    expect(c.captions).toMatchObject({ running: true, lang: 'it' });
    expect(c.annotate.disabledFor).toEqual(['p2']);
    expect(aiStore.getState().policy?.enabled).toBe(true);
  });

  it('keeps the offset of the breakout clock from the server now', () => {
    bus.emit('breakout.state', srv('breakout.state', {
      state: { active: true, isManager: false, now: 9_000, isMain: false, endsAt: 0, allowReturn: true, helpRequested: false, room: { index: 2, name: 'Room 2' } },
    }));
    expect(roomStore.getState().breakout).toMatchObject({ clockOffset: 8_000, myRoom: { index: 2, name: 'Room 2' } });
  });

  it('clears stale peers, chat, polls and panels when the room changes', () => {
    join('r1');
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: { t: 'chat.msg', msgId: 'm1', text: 'hi', kind: 'text', private: false, sentAt: 1 }, encrypted: false });
    uiStore.getState().open('poll');
    uiStore.getState().pin('p1');
    join('r2', ['p9']);
    expect([...peersStore.getState().peers.keys()]).toEqual(['p9']);
    expect(chatStore.getState().messages).toEqual([]);
    expect(collabStore.getState().polls).toEqual([]);
    expect(uiStore.getState().panels).toEqual([]);
    expect(uiStore.getState().pinnedTile).toBeNull();
    expect(roomStore.getState().roomId).toBe('r2');
  });

  it('a resumed join in the same room keeps the chat and replaces the peer snapshot', () => {
    join('r1', ['p1', 'p2']);
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: { t: 'chat.msg', msgId: 'm1', text: 'hi', kind: 'text', private: false, sentAt: 1 }, encrypted: false });
    bus.emit('signaling.state', { state: 'reconnecting' });
    expect(roomStore.getState().connection).toBe('resuming');
    join('r1', ['p2'], { resumed: true });
    expect(roomStore.getState().connection).toBe('joined');
    expect(chatStore.getState().messages).toHaveLength(1);
    expect([...peersStore.getState().peers.keys()]).toEqual(['p2']);
  });

  it('welcome after a failed resume falls back to connecting', () => {
    join('r1');
    bus.emit('signaling.state', { state: 'reconnecting' });
    bus.emit('session.welcome', srv('session.welcome', welcome({ resumed: false })));
    expect(roomStore.getState().connection).toBe('connecting');
  });

  it('room.exit and session.kicked drop room state; kicked keeps the room for the end screen', () => {
    join('r1');
    bus.emit('session.kicked', srv('session.kicked', { kind: 'kick', banned: false }));
    expect(roomStore.getState()).toMatchObject({ connection: 'ended', endedReason: 'kick', roomId: 'r1' });
    expect(peersStore.getState().peers.size).toBe(0);
    bus.emit('room.exit', { reason: 'user' });
    expect(roomStore.getState()).toMatchObject({ roomId: null, connection: 'idle', selfPeerId: 'me' });
  });

  it('handles denial, lobby, flags and time limit', () => {
    bus.emit('room.denied', srv('room.denied', { reason: 'locked' }));
    expect(roomStore.getState()).toMatchObject({ connection: 'denied', deniedReason: 'locked' });
    bus.emit('lobby.waiting', srv('lobby.waiting', { position: 1, since: 1 }));
    expect(roomStore.getState().connection).toBe('lobby');
    join('r1');
    bus.emit('room.updated', srv('room.updated', { locked: true }));
    expect(roomStore.getState()).toMatchObject({ locked: true, joinLocked: false });
    bus.emit('room.timelimit.started', srv('room.timelimit.started', { durationMs: 1, endsAt: 500, remainingMs: 1, reached: false }));
    bus.emit('room.timelimit.ended', srv('room.timelimit.ended', { graceMs: 15000, disconnectAt: 900 }));
    expect(roomStore.getState().timeLimit).toEqual({ endsAt: 500, graceUntil: 900 });
  });
});

describe('peers', () => {
  beforeEach(() => {
    join('r1');
  });

  it('joined, updated and left', () => {
    bus.emit('room.peer.joined', srv('room.peer.joined', { peer: peerInfo('p2') }));
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: 'p2', changes: { media: { audio: false, hand: true } } }));
    expect(peersStore.getState().peers.get('p2')?.status).toMatchObject({ audio: false, hand: true, video: false });
    uiStore.getState().pin('p2');
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: 'p2', reason: 'left' }));
    expect(peersStore.getState().peers.has('p2')).toBe(false);
    expect(uiStore.getState().pinnedTile).toBeNull();
  });

  it('a role change of the local peer updates roomStore.role', () => {
    bus.emit('room.peer.updated', srv('room.peer.updated', { peerId: 'me', changes: { role: 'presenter' } }));
    expect(roomStore.getState().role).toBe('presenter');
    expect(peersStore.getState().self?.role).toBe('presenter');
  });

  it('keeps `failed` (give-up tile) until the next ICE state other than `failed`; a transient `failed` does not set it', () => {
    const conn = (): { ice: string; failed: boolean } | undefined => peersStore.getState().peers.get('p1')?.connection;
    bus.emit('peer.connection', { peerId: 'p1', ice: 'failed' });
    expect(conn()?.failed).toBe(false);
    bus.emit('peer.connection', { peerId: 'p1', ice: 'failed', failed: true });
    expect(conn()).toMatchObject({ ice: 'failed', failed: true });
    bus.emit('peer.connection', { peerId: 'p1', signaling: 'reconnecting' });
    expect(conn()?.failed).toBe(true); // a signaling-only update does not clear it
    bus.emit('peer.connection', { peerId: 'p1', ice: 'new' }); // retry: a new generation
    expect(conn()).toMatchObject({ ice: 'new', failed: false });
  });

  it('routes local transport events and ignores ones for departed peers', () => {
    const stream = {} as MediaStream;
    bus.emit('peer.stream', { peerId: 'p1', role: 'cam', stream });
    bus.emit('peer.path', { peerId: 'p1', path: 'relayed', rttMs: 40, bitrateKbps: 900 });
    bus.emit('peer.connection', { peerId: 'p1', ice: 'connected' });
    bus.emit('peer.speaking', { peerId: 'p1', speaking: true, level: 0.5 });
    const p = peersStore.getState().peers.get('p1');
    expect(p?.streams.cam).toBe(stream);
    expect(p?.connection).toMatchObject({ path: 'relayed', rttMs: 40, ice: 'connected', bitrateKbps: 900 });
    expect(p?.speaking).toBe(true);
    bus.emit('peer.stream', { peerId: 'ghost', role: 'cam', stream });
    expect(peersStore.getState().peers.has('ghost')).toBe(false);
  });

  it('fails the transfers of a peer that leaves', () => {
    bus.emit('transfer.progress', { transferId: 't', peerId: 'p1', direction: 'receive', name: 'f', size: 10, bytes: 1, state: 'active' });
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: 'p1', reason: 'timeout' }));
    expect(collabStore.getState().files.transfers.get('t')?.state).toBe('failed');
  });
});

describe('chat', () => {
  beforeEach(() => {
    join('r1');
  });
  const m = (id: string, over = {}) => ({ t: 'chat.msg' as const, msgId: id, text: id, kind: 'text' as const, private: false, sentAt: 1, ...over });

  it('takes the author from the channel and files private messages under the sender', () => {
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('a'), encrypted: false });
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('b', { private: true }), encrypted: true });
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('c', { kind: 'ai' }), encrypted: false });
    const msgs = chatStore.getState().messages;
    expect(msgs.map((x) => [x.id, x.from, x.conversation, x.kind, x.enc])).toEqual([
      ['a', 'p1', 'all', 'text', undefined],
      ['b', 'p1', 'p1', 'text', true],
      ['c', 'p1', 'all', 'ai', undefined],
    ]);
  });

  it('routes a peer kind:ai message to all or the private thread, never to the local AI conversation', () => {
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('x', { kind: 'ai', private: true }), encrypted: false });
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'y', text: 'y', kind: 'ai', private: false } }, { senderId: 'p1' }));
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'z', text: 'z', kind: 'ai', private: true } }, { senderId: 'p1', targetPeerId: 'me' }));
    bus.emit('dc.chat.msg', { peerId: 'ai', msg: m('w', { private: true }), encrypted: false });
    expect(chatStore.getState().messages.map((x) => [x.id, x.conversation, x.kind])).toEqual([
      ['x', 'p1', 'ai'], ['y', 'all', 'ai'], ['z', 'p1', 'ai'], ['w', 'all', 'text'],
    ]);
    expect(chatStore.getState().messages.some((x) => x.conversation === 'ai')).toBe(false);
  });

  it('dedupes the DataChannel copy against the relay copy and ignores sealed relay bodies', () => {
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('a'), encrypted: false });
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'a', text: 'a', kind: 'text', private: false } }, { senderId: 'p1' }));
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'z', text: 'z', kind: 'text', private: false } }, { senderId: 'p1' }));
    bus.emit('chat.relay', srv('chat.relay', { body: { alg: 'AES-GCM', iv: 'x', ct: 'y' } as never }, { senderId: 'p1' }));
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'q', text: 'q', kind: 'text', private: false } }));
    expect(chatStore.getState().messages.map((x) => x.id)).toEqual(['a', 'z']);
  });

  it('stores own messages without unread and only the author can edit or delete', () => {
    chatStore.getState().setActiveConversation('all');
    bus.emit('chat.sent', { msg: m('mine'), to: 'p1' });
    expect(chatStore.getState().messages[0]).toMatchObject({ from: 'me', conversation: 'p1', to: 'p1' });
    expect(chatStore.getState().unread).toEqual({});
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('theirs'), encrypted: false });
    bus.emit('dc.chat.edit', { peerId: 'p2', edit: { t: 'chat.edit', msgId: 'theirs', text: 'forged' } });
    bus.emit('dc.chat.delete', { peerId: 'p2', del: { t: 'chat.delete', msgId: 'theirs' } });
    expect(chatStore.getState().messages.find((x) => x.id === 'theirs')).toMatchObject({ text: 'theirs', deleted: false });
    bus.emit('dc.chat.edit', { peerId: 'p1', edit: { t: 'chat.edit', msgId: 'theirs', text: 'fixed' } });
    bus.emit('dc.chat.reaction', { peerId: 'p2', reaction: { t: 'chat.reaction', msgId: 'theirs', emoji: '\u{1F44D}', op: 'add' } });
    expect(chatStore.getState().messages.find((x) => x.id === 'theirs')).toMatchObject({ text: 'fixed', reactions: { '\u{1F44D}': ['p2'] } });
  });

  it('P5-T02: own edit, delete and reaction land under the local peer id; a room emoji becomes a burst with the server sender', () => {
    bus.emit('chat.sent', { msg: m('mine') });
    bus.emit('chat.edited', { msgId: 'mine', text: 'changed' });
    bus.emit('chat.reacted', { msgId: 'mine', emoji: '\u{1F44D}', op: 'add' });
    bus.emit('chat.reacted', { msgId: 'mine', emoji: '\u{1F44D}', op: 'add' });
    expect(chatStore.getState().messages[0]).toMatchObject({ text: 'changed', reactions: { '\u{1F44D}': ['me'] } });
    bus.emit('chat.reacted', { msgId: 'mine', emoji: '\u{1F44D}', op: 'remove' });
    expect(chatStore.getState().messages[0]?.reactions).toEqual({});
    bus.emit('chat.removed', { msgId: 'mine' });
    expect(chatStore.getState().messages[0]).toMatchObject({ deleted: true, text: '' });

    bus.emit('chat.room_emoji', srv('chat.room_emoji', { emoji: '\u{1F389}' }, { senderId: 'p1' }));
    bus.emit('chat.room_emoji', srv('chat.room_emoji', { emoji: '\u{1F389}' })); // no sender: dropped
    bus.emit('chat.room_emoji', srv('chat.room_emoji', { emoji: 'plain text' }, { senderId: 'p1' })); // not an emoji: dropped
    expect(chatStore.getState().bursts.map((b) => [b.emoji, b.from])).toEqual([['\u{1F389}', 'p1']]);
  });

  it('keeps the name the peers list had when the message arrived, from the list and never from the payload', () => {
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('a', { fromName: 'Mallory', name: 'Mallory' }), encrypted: false });
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'b', text: 'b', kind: 'text', private: false } }, { senderId: 'p1' }));
    bus.emit('chat.sent', { msg: m('mine') });
    bus.emit('room.peer.left', srv('room.peer.left', { peerId: 'p1', reason: 'left' }));
    bus.emit('dc.chat.msg', { peerId: 'ghost', msg: m('c'), encrypted: false });
    expect(chatStore.getState().messages.map((x) => [x.id, x.fromName])).toEqual([
      ['a', 'name-p1'],
      ['b', 'name-p1'],
      ['mine', 'name-me'],
      ['c', undefined],
    ]);
  });

  it('a private relay copy (targetPeerId set) goes to the conversation of its sender, and a public one to the room', () => {
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'p', text: 'p', kind: 'text', private: true } }, { senderId: 'p1', targetPeerId: 'me' }));
    bus.emit('chat.relay', srv('chat.relay', { body: { msgId: 'q', text: 'q', kind: 'text', private: false } }, { senderId: 'p1' }));
    expect(chatStore.getState().messages.map((x) => [x.id, x.conversation])).toEqual([['p', 'p1'], ['q', 'all']]);
  });

  it('chat.failed flags the own message and nothing else', () => {
    bus.emit('chat.sent', { msg: m('mine') });
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('theirs'), encrypted: false });
    bus.emit('chat.failed', { msgId: 'mine' });
    bus.emit('chat.failed', { msgId: 'unknown' });
    expect(chatStore.getState().messages.map((x) => [x.id, x.failed])).toEqual([['mine', true], ['theirs', undefined]]);
  });

  it('timestamps received messages with the local clock, not the sender clock', () => {
    clock = 777;
    bus.emit('dc.chat.msg', { peerId: 'p1', msg: m('a', { sentAt: 1 }), encrypted: false });
    expect(chatStore.getState().messages[0]?.ts).toBe(777);
  });
});

describe('collaboration, AI and media', () => {
  beforeEach(() => {
    join('r1');
  });

  it('tracks polls, whiteboard actions, annotations and the player', () => {
    bus.emit('poll.update', srv('poll.update', { poll: poll('a') }));
    bus.emit('poll.update', srv('poll.update', { poll: poll('a', 2) }));
    bus.emit('poll.deleted', srv('poll.deleted', { pollId: 'gone', deletedBy: 'p1' }));
    expect(collabStore.getState().polls.map((p) => p.totalVotes)).toEqual([2]);
    bus.emit('poll.list', srv('poll.list', { polls: [] }));
    expect(collabStore.getState().polls).toEqual([]);

    bus.emit('wb.action', srv('wb.action', { action: 'open', version: 3 }));
    bus.emit('wb.action', srv('wb.action', { action: 'lock' }));
    bus.emit('wb.action', srv('wb.action', { action: 'bgcolor', color: '#ffffff' }));
    // the flags follow the frames; the version does not (it belongs to the whiteboard model, which applies frames in order)
    expect(collabStore.getState().whiteboard).toMatchObject({ open: true, locked: true, bg: '#ffffff', version: 0 });
    bus.emit('wb.object.upsert', srv('wb.object.upsert', { objectId: 'o', version: 12, authorId: 'p1', authorName: 'x', object: { type: 'rect' } }));
    bus.emit('wb.object.remove', srv('wb.object.remove', { objectId: 'o', version: 13 }));
    expect(collabStore.getState().whiteboard.version).toBe(0);

    bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: 'p1', allowed: false }, { senderId: 'p1' }));
    bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: 'p1', allowed: false }, { senderId: 'p1' }));
    expect(collabStore.getState().annotate.disabledFor).toEqual(['p1']);
    bus.emit('annotate.permissions', srv('annotate.permissions', { screenOwnerId: 'p1', allowed: true }, { senderId: 'p1' }));
    expect(collabStore.getState().annotate.disabledFor).toEqual([]);

    bus.emit('player.open', srv('player.open', { url: 'https://x.test/a.mp4' }, { senderId: 'p1' }));
    expect(collabStore.getState().player).toMatchObject({ open: true, openedBy: 'p1', kind: 'video' });
    bus.emit('player.close', srv('player.close', {}));
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('streams AI answers', () => {
    bus.emit('ai.chunk', srv('ai.chunk', { requestId: 'r', seq: 0, delta: 'a', requestedBy: 'p1', prompt: 'q' }));
    bus.emit('ai.chunk', srv('ai.chunk', { requestId: 'r', seq: 1, delta: 'b', requestedBy: 'p1' }));
    bus.emit('ai.done', srv('ai.done', { requestId: 'r', finishReason: 'stop', text: 'ab', requestedBy: 'p1' }));
    bus.emit('ai.error', srv('ai.error', { requestId: 'e', code: 'rate.limited', message: 'm', requestedBy: 'p1' }));
    expect(aiStore.getState().streams['r']).toMatchObject({ text: 'ab', status: 'done', prompt: 'q' });
    expect(aiStore.getState().streams['e']).toMatchObject({ status: 'error' });
    bus.emit('ai.providers', { providers: [{ id: 'o', name: 'O', defaultModel: 'm', models: ['m'], hasServerKey: false }] });
    expect(aiStore.getState().providers).toHaveLength(1);
  });

  it('mirrors device selections into persisted settings and hydrates from them at bind time', () => {
    bus.emit('media.selected', { mic: 'mic-1' });
    bus.emit('media.selected', { cam: 'cam-1', speaker: 'spk-1' });
    expect(settingsStore.getState().devices).toEqual({ mic: 'mic-1', cam: 'cam-1', speaker: 'spk-1' });

    unbind();
    mediaStore.getState().reset();
    settingsStore.getState().set('noiseSuppression', 'rnnoise');
    settingsStore.getState().set('pushToTalk', true);
    unbind = bindStores(bus, { now: () => clock });
    expect(mediaStore.getState().selected.mic).toBe('mic-1');
    expect(mediaStore.getState().effects.noise).toBe('rnnoise');
    expect(mediaStore.getState().ptt.enabled).toBe(true);
  });

  it('routes local media, permission, recording and effect events', () => {
    const stream = {} as MediaStream;
    bus.emit('media.local', { role: 'mic', stream, enabled: true });
    bus.emit('media.permission', { kind: 'video', state: 'denied' });
    bus.emit('media.recording', { state: 'recording', startedAt: 5, mime: 'video/webm' });
    bus.emit('media.effect', { effect: 'vbg', value: 'bogus' });
    bus.emit('media.ptt', { pressed: true });
    const s = mediaStore.getState();
    expect(s.local.mic).toEqual({ stream, enabled: true });
    expect(s.permissions.video).toBe('denied');
    expect(s.recording).toEqual({ state: 'recording', startedAt: 5, mime: 'video/webm' });
    expect(s.effects.vbg).toBe('off');
    expect(s.ptt.pressed).toBe(true);
  });

  it('a throwing foreign listener registered before the bindings does not stop them', () => {
    const errors = vi.fn();
    const b = createEventBus({ onListenerError: errors });
    b.on('room.peer.joined', () => {
      throw new Error('x');
    });
    const off = bindStores(b);
    b.emit('room.peer.joined', srv('room.peer.joined', { peer: peerInfo('p7') }));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(peersStore.getState().peers.has('p7')).toBe(true);
    off();
  });
});

// ---- P4-T13: announced server shutdown ----
describe('session.shutdown (P4-T13)', () => {
  const shutdown = (reconnectAfterMs: number): void => {
    bus.emit('session.shutdown', srv('session.shutdown', { reason: 'restart', message: 'x', reconnectAfterMs }));
  };

  it('moves a joined room to resuming with cause shutdown and a clamped hint', () => {
    join('r1');
    shutdown(3000);
    expect(roomStore.getState()).toMatchObject({ connection: 'resuming', resumeCause: 'shutdown', reconnectAfterMs: 3000 });
  });

  it('clamps a hostile hint and keeps the cause when the socket then drops', () => {
    join('r1');
    shutdown(Number.MAX_SAFE_INTEGER);
    expect(roomStore.getState().reconnectAfterMs).toBe(60_000);
    bus.emit('signaling.state', { state: 'reconnecting' });
    expect(roomStore.getState().resumeCause).toBe('shutdown');
    shutdown(-5);
    expect(roomStore.getState().reconnectAfterMs).toBe(0);
    shutdown(Number.NaN);
    expect(roomStore.getState().reconnectAfterMs).toBeNull();
  });

  it('is cleared by a resumed join, a fresh join and room.exit; a plain network loss has no cause', () => {
    join('r1');
    bus.emit('signaling.state', { state: 'reconnecting' });
    expect(roomStore.getState()).toMatchObject({ connection: 'resuming', resumeCause: null, reconnectAfterMs: null });
    shutdown(2000);
    join('r1', ['p1'], { resumed: true });
    expect(roomStore.getState()).toMatchObject({ connection: 'joined', resumeCause: null, reconnectAfterMs: null });
    shutdown(2000);
    bus.emit('room.exit', { reason: 'user' });
    expect(roomStore.getState()).toMatchObject({ resumeCause: null, reconnectAfterMs: null });
  });

  it('is ignored outside a room', () => {
    shutdown(2000);
    expect(roomStore.getState()).toMatchObject({ connection: 'idle', resumeCause: null });
  });
});
