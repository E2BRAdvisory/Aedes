import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../core/events/EventBus';
import { SignalingRequestError } from '../core/signaling/ack';
import { collabStore } from '../store/collabStore';
import { roomStore } from '../store/roomStore';
import { buildPlayer, getPlayer, isSafePlayerUrl, setPlayer } from './services';

const SELF = '0190a5c2-7e00-7000-8000-00000000f001';
const BOB = '0190a5c2-7e00-7000-8000-00000000f002';
const URL_A = 'https://cdn.example.org/a.mp4';

type Request = (type: string, payload: unknown, options?: unknown) => Promise<unknown>;

function rig(through?: Request) {
  const bus = createEventBus({ onListenerError: (_t, e) => { throw e; } });
  const request = vi.fn<Request>(through ?? (() => Promise.resolve({ kind: 'ack', result: undefined })));
  const handle = buildPlayer({ bus, client: { request } as never });
  return { bus, request, handle };
}

/** A request whose answer the test decides. */
function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  collabStore.getState().reset();
  roomStore.setState({ selfPeerId: null });
  setPlayer(null);
});

describe('isSafePlayerUrl', () => {
  it('is https only on top of the server rules', () => {
    expect(isSafePlayerUrl(URL_A)).toBe(true);
    expect(isSafePlayerUrl('http://cdn.example.org/a.mp4')).toBe(false);
    expect(isSafePlayerUrl('https://10.0.0.1/a.mp4')).toBe(false);
    expect(isSafePlayerUrl('https://localhost/a.mp4')).toBe(false);
    expect(isSafePlayerUrl('')).toBe(false);
    expect(isSafePlayerUrl(`https://cdn.example.org/${'a'.repeat(2048)}`)).toBe(false);
  });

  it('refuses a link that carries the room key: it would go to the server (and to everybody)', () => {
    const key = 'a'.repeat(43);
    for (const url of [
      `https://aedes.example.org/room-1#clavis=${key}`,
      `https://aedes.example.org/room-1#CLAVIS=${key}`,
      `https://aedes.example.org/room-1#x=1&%63lavis=${key}`,
      `https://cdn.example.org/a.mp4?clavis=${key}`,
      'https://cdn.example.org/clavis/a.mp4',
    ]) {
      expect(isSafePlayerUrl(url), url).toBe(false);
    }
    expect(isSafePlayerUrl('https://cdn.example.org/a.mp4#t=10')).toBe(true);
  });
});

describe('player facade (P5-T09)', () => {
  it('is inert until the wiring registers the commands: every request is refused, dismiss still clears the local state', async () => {
    const p = getPlayer();
    expect(p.active).toBe(false);
    expect(await p.open(URL_A)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await p.close()).toEqual({ ok: false, code: 'client.disconnected' });
    collabStore.getState().setPlayer(URL_A, BOB, 'private');
    p.dismiss();
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('setPlayer returns the previous commands and null restores the inert ones', () => {
    const { handle } = rig();
    const previous = setPlayer(handle.api);
    expect(previous.active).toBe(false);
    expect(getPlayer()).toBe(handle.api);
    expect(setPlayer(null)).toBe(handle.api);
    expect(getPlayer().active).toBe(false);
  });

  it('a room-wide open sends player.open without a target and mirrors the room state on the ack (the server never echoes it to its sender)', async () => {
    roomStore.setState({ selfPeerId: SELF });
    const { request, handle } = rig();
    expect(await handle.api.open(URL_A)).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith('player.open', { url: URL_A }, {});
    expect(collabStore.getState().player).toMatchObject({ open: true, url: URL_A, openedBy: SELF, scope: 'room', kind: 'video' });
  });

  it('shares with one peer: the target travels as the envelope target and no room state is written', async () => {
    const { request, handle } = rig();
    expect(await handle.api.open(URL_A, BOB)).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith('player.open', { url: URL_A }, { targetPeerId: BOB });
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('a refusal (player.invalid_url) is returned with its code and leaves the state alone', async () => {
    const { handle } = rig(() => Promise.reject(new SignalingRequestError('player.invalid_url', 'media URL not allowed')));
    expect(await handle.api.open(URL_A)).toEqual({ ok: false, code: 'player.invalid_url' });
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('a failure that is not a signaling refusal becomes client.disconnected, never an exception', async () => {
    const { handle } = rig(() => Promise.reject(new TypeError('boom')));
    expect(await handle.api.open(URL_A)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await handle.api.close()).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('close sends player.close and clears the mirror on the ack; a refused close keeps the player', async () => {
    collabStore.getState().setPlayer(URL_A, BOB, 'room');
    const refused = rig(() => Promise.reject(new SignalingRequestError('rate.limited', 'slow down')));
    expect(await refused.handle.api.close()).toEqual({ ok: false, code: 'rate.limited' });
    expect(collabStore.getState().player.open).toBe(true);
    const { request, handle } = rig();
    expect(await handle.api.close()).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith('player.close', {});
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('dismiss closes the local player without any request', () => {
    const { request, handle } = rig();
    collabStore.getState().setPlayer(URL_A, BOB, 'private');
    handle.api.dismiss();
    expect(request).not.toHaveBeenCalled();
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('an ack that arrives after the room was left does not write into the store of the next visit', async () => {
    roomStore.setState({ selfPeerId: SELF });
    const d = deferred();
    const { bus, handle } = rig(() => d.promise);
    const pending = handle.api.open(URL_A);
    bus.emit('room.exit', { reason: 'user' });
    d.resolve({ kind: 'ack' });
    expect(await pending).toEqual({ ok: true });
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('nor after a new room.joined (resume or another room): the snapshot is the truth', async () => {
    roomStore.setState({ selfPeerId: SELF });
    const d = deferred();
    const { bus, handle } = rig(() => d.promise);
    const pending = handle.api.open(URL_A);
    bus.emit('room.joined', { id: 'x', type: 'room.joined', payload: {}, timestamp: 1 } as never);
    d.resolve({ kind: 'ack' });
    await pending;
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('after dispose: new commands are refused, an ack in flight changes nothing, listeners are gone, dispose is idempotent', async () => {
    roomStore.setState({ selfPeerId: SELF });
    const d = deferred();
    const { bus, request, handle } = rig(() => d.promise);
    const before = bus.listenerCount();
    expect(before).toBeGreaterThan(0);
    const pending = handle.api.open(URL_A);
    handle.dispose();
    handle.dispose();
    expect(bus.listenerCount()).toBe(0);
    d.resolve({ kind: 'ack' });
    await pending;
    expect(collabStore.getState().player.open).toBe(false);
    request.mockClear();
    expect(await handle.api.open(URL_A)).toEqual({ ok: false, code: 'client.disconnected' });
    expect(request).not.toHaveBeenCalled();
  });
});
