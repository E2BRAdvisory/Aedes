import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { roomStore } from '../store/roomStore';
import { clavisService } from './services';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const KEY_STD = KEY.replaceAll('-', '+').replaceAll('_', '/');
const KEY_HEX = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
const ROOM = 'ae-room-1';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const PEER = '0190a5c2-7e00-7000-8000-000000000002';

const leaks = (value: unknown): boolean => {
  let text: string;
  try {
    text = JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v instanceof Error ? v.message : v));
  } catch {
    text = String(value);
  }
  return text.includes(KEY) || text.includes(KEY_STD) || text.includes(KEY_HEX);
};

beforeEach(() => {
  clavisService.reset({ forget: true });
  window.history.replaceState(null, '', '/');
  window.sessionStorage.clear();
  window.localStorage.clear();
});
afterEach(() => {
  clavisService.reset({ forget: true });
});

const install = (): void => {
  clavisService.installRelayCodec({ setRelayCodec: () => undefined });
};

describe('ClavisService.capture', () => {
  it('removes the fragment from the address bar, keeps the key in sessionStorage only and publishes the fingerprint', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}?name=Al#clavis=${KEY}`);
    await clavisService.capture(ROOM);
    expect(clavisService.getSnapshot().status).toBe('pending'); // "active" only once the codec is installed
    expect(roomStore.getState().clavis.enabled).toBe(false);
    install();
    expect(window.location.hash).toBe('');
    expect(window.location.pathname + window.location.search).toBe(`/join/${ROOM}?name=Al`);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
    const snap = clavisService.getSnapshot();
    expect(snap).toEqual({ status: 'on', fingerprint: '6f46 abcb 7b36 2371', differentKey: 0, unreadable: 0, mismatch: 0, persisted: true });
    expect(roomStore.getState().clavis).toEqual({ enabled: true, fingerprint: '6f46 abcb 7b36 2371' });
    expect(clavisService.shareFragment()).toBe(`#clavis=${KEY}`);
    expect(clavisService.active).toBe(true);
  });

  it('a second capture without a fragment (StrictMode, reload) keeps the key', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    await clavisService.capture(ROOM);
    await clavisService.capture(ROOM);
    install();
    expect(clavisService.getSnapshot().status).toBe('on');
    clavisService.reset(); // a reload of the tab: the key comes back from sessionStorage
    await clavisService.capture(ROOM);
    install();
    expect(clavisService.getSnapshot().fingerprint).toBe('6f46 abcb 7b36 2371');
  });

  it('a malformed key is removed, ignored and reported; the room works without E2EE', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=not-a-key`);
    await clavisService.capture(ROOM);
    expect(window.location.hash).toBe('');
    expect(clavisService.getSnapshot().status).toBe('invalid');
    expect(clavisService.relayCodec()).toBeUndefined();
    expect(clavisService.fpAuthFor(ID, PEER)).toBeUndefined();
    expect(clavisService.shareFragment()).toBe('');
    expect(roomStore.getState().clavis.enabled).toBe(false);
  });

  describe('the key belongs to the room it was captured for', () => {
    const ROOM_B = 'ae-room-2';
    const KEY_B = 'C'.repeat(42) + 'A';
    const chat = { id: ID, type: 'chat.relay', payload: { body: { msgId: PEER, text: 'hi', kind: 'text', private: false } }, timestamp: 1 };
    const enter = async (room: string, fragment = ''): Promise<void> => {
      window.history.replaceState(null, '', `/join/${room}${fragment}`);
      await clavisService.capture(room);
      install();
    };

    it('A with a clavis, then B without: off, no codec, no fingerprint, nothing sealed with the key or kid of A', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      const kidA = clavisService.getSnapshot().fingerprint;
      expect(kidA).toBe('6f46 abcb 7b36 2371');
      const heldFromA = clavisService.relayCodec(); // a codec object that outlives the room
      await enter(ROOM_B);
      expect(clavisService.getSnapshot()).toMatchObject({ status: 'off', fingerprint: null });
      expect(clavisService.relayCodec()).toBeUndefined();
      expect(clavisService.fpAuthFor(ID, PEER)).toBeUndefined();
      expect(clavisService.shareFragment()).toBe('');
      expect(clavisService.active).toBe(false);
      expect(roomStore.getState().clavis).toEqual({ enabled: false, fingerprint: null });
      // the stale codec of A must refuse (fail closed): never a sealed field made with A's key, never plaintext
      await expect(heldFromA?.wrap?.(chat as never)).rejects.toThrow();
    });

    it('A -> B -> back to A without a fragment: A\'s key comes back from its own per-room copy', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      await enter(ROOM_B);
      expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
      await enter(ROOM);
      expect(clavisService.getSnapshot().fingerprint).toBe('6f46 abcb 7b36 2371');
      expect(clavisService.shareFragment()).toBe(`#clavis=${KEY}`);
    });

    it('A with a clavis, then B with ANOTHER clavis: the fingerprint and kid are those of B', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      await enter(ROOM_B, `#clavis=${KEY_B}`);
      const snap = clavisService.getSnapshot();
      expect(snap.status).toBe('on');
      expect(snap.fingerprint).not.toBe('6f46 abcb 7b36 2371');
      expect(clavisService.shareFragment()).toBe(`#clavis=${KEY_B}`);
      const wrapped = (await clavisService.relayCodec()?.wrap?.({ ...chat, payload: { body: chat.payload.body } } as never)) as unknown as { payload: { body: { kid: string } } };
      expect(`${wrapped.payload.body.kid.slice(0, 4)} ${wrapped.payload.body.kid.slice(4)}`.startsWith(snap.fingerprint?.slice(0, 9) ?? 'x')).toBe(true);
      expect(wrapped.payload.body.kid).not.toBe('6f46abcb');
    });

    it('a derivation still running for A when the tab moves to B never installs A\'s key', async () => {
      window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
      const inFlight = clavisService.capture(ROOM); // not awaited
      window.history.replaceState(null, '', `/join/${ROOM_B}`);
      await clavisService.capture(ROOM_B);
      await inFlight;
      install();
      expect(clavisService.getSnapshot()).toMatchObject({ status: 'off', fingerprint: null });
      expect(clavisService.active).toBe(false);
      expect(clavisService.relayCodec()).toBeUndefined();
    });

    it('an adopt in flight for A is dropped the same way', async () => {
      const inFlight = clavisService.adopt(ROOM, KEY);
      await clavisService.capture(ROOM_B);
      await inFlight;
      install();
      expect(clavisService.active).toBe(false);
      expect(clavisService.shareFragment()).toBe('');
    });

    it('breakout sub-rooms use the main room id: the same id changes nothing, counters included', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      clavisService.noteFpMismatch(PEER);
      await clavisService.capture(ROOM); // what a sub-room would pass: its main room id
      expect(clavisService.getSnapshot()).toMatchObject({ status: 'on', mismatch: 1, fingerprint: '6f46 abcb 7b36 2371' });
    });

    it('counters of A never reach B', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      clavisService.noteFpMismatch(PEER);
      const stranger = await createStranger();
      const theirs = await stranger.wrap?.(chat as never);
      await clavisService.relayCodec()?.unwrap?.({ ...theirs, senderId: PEER } as never);
      expect(clavisService.getSnapshot()).toMatchObject({ differentKey: 1, mismatch: 1 });
      await enter(ROOM_B, `#clavis=${KEY_B}`);
      expect(clavisService.getSnapshot()).toMatchObject({ differentKey: 0, mismatch: 0, unreadable: 0 });
    });

    it('reset({forget}) removes only the copy of the current room', async () => {
      await enter(ROOM, `#clavis=${KEY}`);
      await enter(ROOM_B, `#clavis=${KEY_B}`);
      expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
      clavisService.reset({ forget: true });
      expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM_B}`)).toBeNull();
      expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
      expect(clavisService.getSnapshot().status).toBe('off');
    });
  });

  it('counts peers with another key or plaintext, unreadable fields and attestation failures; clearPeer forgets a peer', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    await clavisService.capture(ROOM);
    install();
    const codec = clavisService.relayCodec();
    const stranger = createStranger();
    const theirs = await (await stranger).wrap?.({ id: ID, type: 'chat.relay', payload: { body: { msgId: PEER, text: 'x', kind: 'text', private: false } }, timestamp: 1 } as never);
    const listener = vi.fn();
    const off = clavisService.subscribe(listener);
    await codec?.unwrap?.({ ...theirs, senderId: PEER } as never);
    expect(clavisService.getSnapshot().differentKey).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    await codec?.unwrap?.({ ...theirs, senderId: PEER } as never); // same peer: no new publication
    expect(listener).toHaveBeenCalledTimes(1);
    clavisService.noteFpMismatch(PEER);
    expect(clavisService.getSnapshot().mismatch).toBe(1);
    clavisService.clearPeer(PEER);
    expect(clavisService.getSnapshot()).toMatchObject({ differentKey: 0, mismatch: 0 });
    off();
  });

  it('adopt (NewCall): the key is stored for a reload and the URL never held it', async () => {
    await clavisService.adopt(ROOM, KEY);
    install();
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem(`aedes.clavis.${ROOM}`)).toBe(KEY);
    expect(clavisService.shareFragment()).toBe(`#clavis=${KEY}`);
    await clavisService.adopt('other-room', 'not-a-key');
    expect(clavisService.shareFragment()).toBe(`#clavis=${KEY}`);
  });

  it('the codec waits for the key: a frame wrapped before the derivation ends is sealed, not sent in clear', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    const done = clavisService.capture(ROOM);
    const codec = clavisService.relayCodec();
    const frame = { id: ID, type: 'geo.grant', payload: { requestId: PEER, position: { lat: 1, lon: 1, accuracy: 1, timestamp: 1 } }, timestamp: 1 };
    const wrapped = (await codec?.wrap?.(frame as never)) as unknown as { payload: { position: { enc?: string } } };
    await done;
    expect(wrapped.payload.position.enc).toBe('A256GCM');
  });

  it('a key that could not be kept in the tab is reported, not silently volatile', async () => {
    const blocked = { getItem: () => null, removeItem: () => undefined, setItem: () => { throw new Error('blocked'); } };
    await clavisService.adopt(ROOM, KEY, { location: window.location, history: window.history, storage: blocked });
    install();
    expect(clavisService.getSnapshot().persisted).toBe(false);
  });
});

async function createStranger() {
  const { ClavisKey } = await import('../core/crypto/clavis');
  const { createSealingRelayCodec } = await import('../core/signaling/codec');
  return createSealingRelayCodec(await ClavisKey.derive(Uint8Array.from({ length: 32 }, (_, i) => 99 + i), ROOM));
}

describe('#clavis never leaves the tab', () => {
  it('no fetch, WebSocket frame, postMessage, console line, store or DOM node ever carries the key', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetchSpy);
    const sends: unknown[] = [];
    class SpySocket {
      send(data: unknown): void {
        sends.push(data);
      }
    }
    vi.stubGlobal('WebSocket', SpySocket);
    const posts = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const parentPosts = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const replace = vi.spyOn(window.history, 'replaceState');
    const push = vi.spyOn(window.history, 'pushState');

    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    replace.mockClear();
    await clavisService.capture(ROOM);
    // use everything the service offers
    const codec = clavisService.relayCodec();
    const wrapped = await codec?.wrap?.({ id: ID, type: 'chat.relay', payload: { body: { msgId: PEER, text: 'secret words', kind: 'text', private: false } }, timestamp: 1 } as never);
    await codec?.unwrap?.({ ...(wrapped as object), senderId: PEER } as never);
    await codec?.unwrap?.({ ...(wrapped as object), id: PEER, senderId: PEER } as never); // a failure path
    const hook = clavisService.fpAuthFor(ID, PEER);
    const sdp = `v=0\r\na=fingerprint:sha-256 ${Array.from({ length: 32 }, () => 'AB').join(':')}\r\n`;
    await hook?.verify(sdp, 'offer', await hook.sign(sdp, 'offer'));
    await hook?.verify(sdp, 'offer', 'forged');
    clavisService.noteFpMismatch(PEER);

    // the only history call is the one that removed the fragment, and its URL has no key
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0]?.[2]).toBe(`/join/${ROOM}`);
    expect(leaks(replace.mock.calls)).toBe(false);
    expect(leaks(push.mock.calls)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sends).toEqual([]);
    expect(leaks([posts.mock.calls, parentPosts.mock.calls])).toBe(false);
    for (const c of consoles) expect(leaks(c.mock.calls)).toBe(false);
    expect(leaks(roomStore.getState())).toBe(false);
    expect(leaks(clavisService.getSnapshot())).toBe(false);
    expect(document.documentElement.outerHTML.includes(KEY)).toBe(false);
    expect(window.location.href.includes(KEY)).toBe(false);
    expect(document.referrer.includes(KEY)).toBe(false);
    expect(leaks(wrapped)).toBe(false); // the wire frame has the sealed wrapper only
    expect(JSON.stringify(wrapped)).not.toContain('secret words');
    expect(window.localStorage.length).toBe(0);
  });
});
