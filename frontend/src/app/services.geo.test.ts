/** P5-T25: the facade of the geolocation engine against the real stores and bus. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { peerInfo, srv } from '../store/testing';
import { buildGeo, getGeo, setGeo, subscribeGeoEngine, type GeoHandle } from './services';

const ME = '0190a5c2-7e00-7000-8000-00000000f001';
const BO = '0190a5c2-7e00-7000-8000-00000000f002';
const CY = '0190a5c2-7e00-7000-8000-00000000f003';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FIX = { coords: { latitude: 45.5, longitude: 9.1, accuracy: 12, altitude: null }, timestamp: 1_700_000_000_000 };

let bus: EventBus;
let handle: GeoHandle | null = null;
const sent: { type: string; payload: unknown; targetPeerId: string | undefined }[] = [];
const client = {
  request: (type: string, payload: unknown, opts: { targetPeerId?: string } = {}): Promise<never> => {
    sent.push({ type, payload, targetPeerId: opts.targetPeerId });
    return Promise.resolve({ kind: 'ack', result: undefined } as never);
  },
};

beforeEach(() => {
  sent.length = 0;
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: ME });
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo(ME, { displayName: 'Ada', role: 'presenter' }), [peerInfo(BO, { displayName: 'Bo', role: 'guest' }), peerInfo(CY, { displayName: 'Cy', role: 'host' })]);
  bus = createEventBus();
});
afterEach(() => {
  handle?.dispose();
  handle = null;
  setGeo(null);
  Reflect.deleteProperty(navigator, 'geolocation');
});

describe('the inert default', () => {
  it('has nothing waiting and refuses every command with client.disconnected', async () => {
    const api = getGeo();
    expect(api.active).toBe(false);
    expect(api.snapshot()).toEqual({ incoming: [], outgoing: [] });
    expect(api.snapshot()).toBe(api.snapshot());
    for (const answer of [await api.request(BO), await api.allow('r'), await api.decline('r')]) expect(answer).toEqual({ ok: false, code: 'client.disconnected' });
    expect(() => {
      api.dismiss('r');
    }).not.toThrow();
    api.subscribe(() => undefined)();
  });
});

describe('setGeo / subscribeGeoEngine', () => {
  it('notifies when the engine is replaced or restored, not when it is set again', () => {
    const listener = vi.fn();
    const off = subscribeGeoEngine(listener);
    handle = buildGeo({ bus, client: client as never });
    setGeo(handle.api);
    expect(listener).toHaveBeenCalledTimes(1);
    setGeo(handle.api);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(setGeo(null)).toBe(handle.api);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getGeo().active).toBe(false);
    off();
    setGeo(handle.api);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('buildGeo', () => {
  it('asks with a UUIDv7 and the name from the peers store; only presenter-level users can ask', async () => {
    handle = buildGeo({ bus, client: client as never });
    const r = await handle.api.request(BO);
    expect(r.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect((sent[0]?.payload as { requestId: string }).requestId).toMatch(UUID_V7);
    expect(sent[0]?.targetPeerId).toBe(BO);
    expect(handle.api.snapshot().outgoing[0]).toMatchObject({ targetId: BO, targetName: 'Bo', status: 'waiting' });
    peersStore.getState().applyChanges(ME, { role: 'guest' });
    expect(await handle.api.request(CY)).toEqual({ ok: false, code: 'auth.forbidden' });
    expect(sent).toHaveLength(1);
  });

  it('the roles that make an asker valid come from the peers store at the time of the request', () => {
    handle = buildGeo({ bus, client: client as never });
    bus.emit('geo.request', srv('geo.request', { requestId: '0190a5c2-7e00-7000-8000-0000000000c1' }, { senderId: BO })); // a guest
    expect(handle.api.snapshot().incoming).toEqual([]);
    peersStore.getState().applyChanges(BO, { role: 'presenter' });
    bus.emit('geo.request', srv('geo.request', { requestId: '0190a5c2-7e00-7000-8000-0000000000c2' }, { senderId: BO }));
    expect(handle.api.snapshot().incoming).toEqual([{ requestId: '0190a5c2-7e00-7000-8000-0000000000c2', requesterId: BO, requesterName: 'Bo', state: 'asking' }]);
  });

  it('reads the browser only when the user shares: not at build, not when the request arrives; the API is looked up at that moment', async () => {
    const getCurrentPosition = vi.fn((ok: (f: typeof FIX) => void) => {
      ok(FIX);
    });
    handle = buildGeo({ bus, client: client as never });
    Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true }); // after the build
    const id = '0190a5c2-7e00-7000-8000-0000000000c3';
    bus.emit('geo.request', srv('geo.request', { requestId: id }, { senderId: CY }));
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(await handle.api.allow(id)).toEqual({ ok: true, sent: 'grant' });
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ type: 'geo.grant', payload: { requestId: id, position: { lat: 45.5, lon: 9.1, accuracy: 12, timestamp: 1_700_000_000_000 } }, targetPeerId: CY }]);
  });

  it('no Geolocation API in the browser: the asker is told it is unavailable', async () => {
    handle = buildGeo({ bus, client: client as never });
    const id = '0190a5c2-7e00-7000-8000-0000000000c4';
    bus.emit('geo.request', srv('geo.request', { requestId: id }, { senderId: CY }));
    expect(await handle.api.allow(id)).toEqual({ ok: true, sent: 'deny', reason: 'unavailable' });
    expect(sent[0]).toMatchObject({ type: 'geo.deny', payload: { requestId: id, reason: 'unavailable' }, targetPeerId: CY });
  });

  it('dispose releases the bus listeners and is idempotent; room.exit does the same', () => {
    const base = ['geo.request', 'geo.grant', 'geo.deny', 'room.peer.left', 'room.joined', 'room.exit', 'session.kicked', 'signaling.state'].map((t) => bus.listenerCount(t as never));
    handle = buildGeo({ bus, client: client as never });
    expect(bus.listenerCount('geo.request')).toBe((base[0] ?? 0) + 1);
    handle.dispose();
    handle.dispose();
    expect(['geo.request', 'geo.grant', 'geo.deny', 'room.peer.left', 'room.joined', 'room.exit', 'session.kicked', 'signaling.state'].map((t) => bus.listenerCount(t as never))).toEqual(base);
    handle = buildGeo({ bus, client: client as never });
    bus.emit('room.exit', { reason: 'user' });
    expect(bus.listenerCount('geo.request')).toBe(base[0]);
  });
});
