import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { chatStore } from './chatStore';
import { bindAnnouncements, plainLine } from './liveAnnouncements';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { settingsStore } from './settingsStore';
import { peerInfo } from './testing';

let bus: EventBus;
let said: string[];
let off: () => void;

const joinEv = (id: string, name = `name-${id}`): void => {
  bus.emit('room.peer.joined', { id: 'x', type: 'room.peer.joined', roomId: 'r', payload: { peer: peerInfo(id, { displayName: name }) }, timestamp: 1 } as never);
};
const leftEv = (id: string): void => {
  bus.emit('room.peer.left', { id: 'x', type: 'room.peer.left', roomId: 'r', payload: { peerId: id, reason: 'left' }, timestamp: 1 } as never);
};
const handEv = (id: string, hand: boolean): void => {
  bus.emit('room.peer.updated', { id: 'x', type: 'room.peer.updated', roomId: 'r', payload: { peerId: id, changes: { media: { hand } } }, timestamp: 1 } as never);
};
const chatEv = (peerId: string, text: string, priv = false): void => {
  bus.emit('dc.chat.msg', { peerId, msg: { t: 'chat', msgId: 'm', text, kind: 'text', private: priv, sentAt: 1 } } as never);
};

beforeEach(() => {
  vi.useFakeTimers();
  said = [];
  bus = createEventBus();
  roomStore.setState({ selfPeerId: 'me' });
  peersStore.getState().reset();
  settingsStore.getState().resetAll();
  chatStore.getState().reset();
  chatStore.getState().setViewing(true); // the chat panel is on screen: no toast, so the announcement is the only one
  off = bindAnnouncements(bus, { announce: (m) => void said.push(m) });
});
afterEach(() => {
  off();
  vi.useRealTimers();
  settingsStore.getState().resetAll();
});

describe('announcements', () => {
  it('announces one join after the grouping window, as plain text', () => {
    joinEv('a', 'Ada');
    expect(said).toEqual([]);
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['Ada joined the room']);
  });

  it('groups a burst of joins into one sentence', () => {
    for (const n of ['A', 'B', 'C', 'D', 'E']) joinEv(n.toLowerCase(), n);
    vi.advanceTimersByTime(1500);
    expect(said).toHaveLength(1);
    expect(said[0]).toBe('A, B and 3 more joined the room');
    joinEv('f', 'F');
    joinEv('g', 'G');
    vi.advanceTimersByTime(1500);
    expect(said[1]).toBe('F and G joined the room');
  });

  it('leaves use the name known before the removal', () => {
    peersStore.getState().upsertPeer(peerInfo('b', { displayName: 'Bea' }));
    peersStore.getState().removePeer('b'); // bindings removed it already when the bus event reaches us
    leftEv('b');
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['Bea left the room']);
  });

  it('raised hands (not lowered ones), grouped', () => {
    joinEv('a', 'Ada');
    joinEv('b', 'Bo');
    vi.advanceTimersByTime(1500);
    said.length = 0;
    handEv('a', true);
    handEv('b', false);
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['Ada raised a hand']);
    handEv('a', true);
    handEv('b', true);
    vi.advanceTimersByTime(1500);
    expect(said[1]).toBe('Ada and Bo raised their hands');
  });

  it('chat: one message reads sender and text, a burst is a count, private is said', () => {
    joinEv('a', 'Ada');
    vi.advanceTimersByTime(1500);
    said.length = 0;
    chatEv('a', 'hello\nthere');
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['New message from Ada: hello there']);
    chatEv('a', 'x', true);
    vi.advanceTimersByTime(1500);
    expect(said[1]).toBe('New private message from Ada: x');
    chatEv('a', '1');
    chatEv('a', '2');
    chatEv('a', '3');
    vi.advanceTimersByTime(1500);
    expect(said[2]).toBe('3 new chat messages');
  });

  it('chat: with the panel closed or another tab open the toast says it, so nothing is announced here (no double reading)', () => {
    joinEv('a', 'Ada');
    vi.advanceTimersByTime(1500);
    said.length = 0;
    chatStore.getState().setViewing(false);
    chatEv('a', 'hello');
    bus.emit('chat.relay', { id: 'x', type: 'chat.relay', roomId: 'r', senderId: 'a', payload: { body: { msgId: 'q', text: 'relayed', kind: 'text', private: false } }, timestamp: 1 } as never);
    vi.advanceTimersByTime(5000);
    expect(said).toEqual([]);
    chatStore.getState().setViewing(true);
    chatEv('a', 'again');
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['New message from Ada: again']);
  });

  it('never announces the own events', () => {
    joinEv('me', 'Me');
    handEv('me', true);
    leftEv('me');
    chatEv('me', 'mine');
    vi.advanceTimersByTime(5000);
    expect(said).toEqual([]);
  });

  it('is off when the setting is off, at event time and at flush time', () => {
    settingsStore.getState().set('announcements', false);
    joinEv('a');
    vi.advanceTimersByTime(1500);
    expect(said).toEqual([]);
    settingsStore.getState().set('announcements', true);
    joinEv('b', 'Bo');
    settingsStore.getState().set('announcements', false);
    vi.advanceTimersByTime(1500);
    expect(said).toEqual([]);
  });

  it('names are one line, capped, without control or bidi characters', () => {
    expect(plainLine('a‮b\nc\u0007  d', 40)).toBe('ab c d');
    expect(Array.from(plainLine('x'.repeat(100), 40))).toHaveLength(40);
    joinEv('a', '<b>Bob</b>');
    vi.advanceTimersByTime(1500);
    expect(said).toEqual(['<b>Bob</b> joined the room']); // text, never markup: the live region renders text nodes
  });

  it('a room exit drops pending announcements; unbinding removes the listeners and timers', () => {
    joinEv('a', 'Ada');
    bus.emit('room.exit', { reason: 'user' });
    vi.advanceTimersByTime(5000);
    expect(said).toEqual([]);
    joinEv('b', 'Bo');
    off();
    vi.advanceTimersByTime(5000);
    joinEv('c', 'Cy');
    vi.advanceTimersByTime(5000);
    expect(said).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('bindStores wiring', () => {
  it('passes the injected announcer through and unbinds with the stores', () => {
    const b = createEventBus();
    const out: string[] = [];
    const unbind = bindStores(b, { announce: (m) => {
        out.push(m);
      } });
    b.emit('room.peer.joined', { id: 'x', type: 'room.peer.joined', roomId: 'r', payload: { peer: peerInfo('z', { displayName: 'Zed' }) }, timestamp: 1 } as never);
    vi.advanceTimersByTime(1500);
    expect(out).toEqual(['Zed joined the room']);
    unbind();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('without an announcer nothing is said and nothing breaks', () => {
    const b = createEventBus();
    const unbind = bindStores(b);
    b.emit('room.peer.joined', { id: 'x', type: 'room.peer.joined', roomId: 'r', payload: { peer: peerInfo('z') }, timestamp: 1 } as never);
    expect(() => vi.advanceTimersByTime(1500)).not.toThrow();
    unbind();
  });
});

describe('room exit cancels the grouping timers', () => {
  it('cancels, not just empties: no timer is left pending and the cancel hook is used', () => {
    off();
    const handles: number[] = [];
    const cancelled: unknown[] = [];
    off = bindAnnouncements(bus, {
      announce: (m) => void said.push(m),
      schedule: (fn, ms) => {
        handles.push(handles.length + 1);
        return setTimeout(fn, ms);
      },
      cancel: (h) => {
        cancelled.push(h);
        clearTimeout(h as ReturnType<typeof setTimeout>);
      },
    });
    joinEv('a', 'Ada');
    handEv('a', true);
    expect(vi.getTimerCount()).toBe(2);
    bus.emit('room.exit', { reason: 'user' });
    expect(cancelled).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
