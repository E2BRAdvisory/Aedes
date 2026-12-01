import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRoomBackground, getRoomBackground, setRoomBackground, type RoomBackgroundDeps } from './services';

const ID = 'bg-00000000-0000-4000-8000-000000000001';

function deps(over: Partial<RoomBackgroundDeps['store']> = {}) {
  const urls: string[] = [];
  const revoked: string[] = [];
  const store: RoomBackgroundDeps['store'] = {
    available: true,
    add: vi.fn(() => Promise.resolve({ ok: true as const, id: ID, name: 'a.png' })),
    list: vi.fn(() => Promise.resolve([{ id: ID, name: 'a.png' }])),
    load: vi.fn((id: string) => Promise.resolve(id === ID ? new Blob(['x']) : null)),
    remove: vi.fn(() => Promise.resolve()),
    getRoomImage: vi.fn(() => Promise.resolve(null)),
    setRoomImage: vi.fn(() => Promise.resolve(true)),
    ...over,
  };
  return { store, urls, revoked, createObjectURL: () => { const u = `blob:x/${String(urls.length + 1)}`; urls.push(u); return u; }, revokeObjectURL: (u: string) => { revoked.push(u); } };
}

afterEach(() => {
  setRoomBackground(null);
});

describe('createRoomBackground', () => {
  it('offers the six presets by id, in order', () => {
    expect(createRoomBackground(deps()).presets).toEqual(['preset-ardesia', 'preset-basalto', 'preset-lava', 'preset-calce', 'preset-ossidiana', 'preset-travertino']);
  });

  it('opens a preset as a file of the app, with nothing to release', async () => {
    const d = deps();
    const picture = await createRoomBackground(d).open('preset-lava');
    expect(picture?.url).toBe('/images/room-background/lava.webp');
    picture?.release();
    expect(d.urls).toEqual([]);
    expect(d.store.load).not.toHaveBeenCalled();
  });

  it('opens an upload through an object URL that is released once, however often release is called', async () => {
    const d = deps();
    const picture = await createRoomBackground(d).open(ID);
    expect(picture?.url).toBe('blob:x/1');
    picture?.release();
    picture?.release();
    expect(d.revoked).toEqual(['blob:x/1']);
  });

  it('answers null for an id that is neither a preset nor a stored upload', async () => {
    const api = createRoomBackground(deps());
    expect(await api.open('bg-00000000-0000-4000-8000-0000000000ff')).toBeNull();
    expect(await api.open('https://x.example/a.png')).toBeNull();
    expect(await api.open('preset-nope')).toBeNull();
  });

  it('tells the listeners after an upload, a removal and a per-room change, not after a refusal', async () => {
    const d = deps({ add: vi.fn(() => Promise.resolve({ ok: false as const, code: 'type' as const })), setRoomImage: vi.fn(() => Promise.resolve(false)) });
    const api = createRoomBackground(d);
    const seen = vi.fn();
    const off = api.subscribe(seen);
    await api.add(new File(['x'], 'a.png'));
    await api.setRoomImage('standup', 'preset-lava');
    expect(seen).not.toHaveBeenCalled();
    await api.remove(ID);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    await api.remove(ID);
    expect(seen).toHaveBeenCalledTimes(1);

    const ok = createRoomBackground(deps());
    const seen2 = vi.fn();
    ok.subscribe(seen2);
    await ok.add(new File(['x'], 'a.png'));
    await ok.setRoomImage('standup', 'preset-lava');
    expect(seen2).toHaveBeenCalledTimes(2);
  });

  it('lists nothing, instead of failing, when the browser has no storage', async () => {
    const api = createRoomBackground(deps({ available: false, list: vi.fn(() => Promise.reject(new Error('indexedDB unavailable'))) }));
    expect(api.canStore).toBe(false);
    expect(await api.list()).toEqual([]);
  });
});

describe('getRoomBackground', () => {
  it('builds the browser one once; without IndexedDB it cannot store but still offers the presets', async () => {
    const api = getRoomBackground();
    expect(getRoomBackground()).toBe(api);
    expect(api.presets).toHaveLength(6);
    expect(api.canStore).toBe(typeof indexedDB !== 'undefined');
    if (!api.canStore) expect(await api.list()).toEqual([]);
  });

  it('can be replaced for a test and put back', () => {
    const mine = createRoomBackground(deps());
    setRoomBackground(mine);
    expect(getRoomBackground()).toBe(mine);
    setRoomBackground(null);
    expect(getRoomBackground()).not.toBe(mine);
  });
});
