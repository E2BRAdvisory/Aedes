import { describe, expect, it, vi } from 'vitest';

import {
  BUTTON_FLAGS,
  BUTTON_GROUPS,
  CONTROL_FLAGS,
  controlEnabled,
  controlMap,
  createButtonFlagsStore,
  filterControls,
  filterHandlers,
  flagOn,
  gateTileMenu,
  NO_BUTTON_FLAGS,
  parseButtons,
} from './features';

const ok = (message: unknown): Response => ({ ok: true, json: () => Promise.resolve({ message }) }) as unknown as Response;

describe('the catalogue', () => {
  it('has about 77 flags in the eight groups of the config, without repeats', () => {
    expect(BUTTON_GROUPS).toEqual(['main', 'chat', 'caption', 'settings', 'remote', 'local', 'whiteboard', 'ai']);
    const all = BUTTON_GROUPS.flatMap((g) => BUTTON_FLAGS[g].map((f) => `${g}.${f}`));
    expect(all).toHaveLength(77);
    expect(new Set(all).size).toBe(77);
  });

  it('uses snake_case names, and the names the backend config already knows', () => {
    for (const g of BUTTON_GROUPS) for (const f of BUTTON_FLAGS[g]) expect(f).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
    const has = (g: keyof typeof BUTTON_FLAGS, f: string): boolean => (BUTTON_FLAGS[g] as readonly string[]).includes(f);
    expect(has('main', 'pip')).toBe(true);
    expect(has('settings', 'noise_suppression')).toBe(true);
    expect(has('remote', 'audio_click_allowed')).toBe(true);
    expect(has('remote', 'video_click_allowed')).toBe(true);
    expect(has('ai', 'chat')).toBe(true);
  });

  it('points every control at a flag that exists', () => {
    for (const [id, [group, flag]] of Object.entries(CONTROL_FLAGS)) expect((BUTTON_FLAGS[group] as readonly string[]).includes(flag), id).toBe(true);
  });
});

describe('parseButtons', () => {
  it('is empty for false and for anything that is not an object', () => {
    for (const m of [false, null, undefined, 'x', 3, []]) expect(parseButtons(m)).toEqual(NO_BUTTON_FLAGS);
  });

  it('keeps the booleans of known flags and drops the rest', () => {
    const flags = parseButtons({
      main: { mic: false, pip: true, unknown_flag: false, cam: 'no', hand: 0 },
      chat: { gif: false },
      mystery: { x: false },
      remote: 'not an object',
      ai: [],
    });
    expect(flags).toEqual({ main: { mic: false, pip: true }, chat: { gif: false } });
  });

  it('does not read inherited properties', () => {
    const polluted = Object.create({ main: { mic: false } }) as unknown;
    expect(parseButtons(polluted)).toEqual({});
  });
});

describe('flagOn and controlEnabled', () => {
  it('treats an absent flag as on and only false as off', () => {
    const flags = parseButtons({ main: { mic: false, cam: true } });
    expect(flagOn(flags, 'main', 'mic')).toBe(false);
    expect(flagOn(flags, 'main', 'cam')).toBe(true);
    expect(flagOn(flags, 'main', 'hand')).toBe(true);
    expect(flagOn(flags, 'chat', 'gif')).toBe(true);
  });

  it('answers the same for the dock, the shortcut, the tile menu and the voice command of one control', () => {
    const flags = parseButtons({ main: { annotate: false, recording: false }, remote: { audio_click_allowed: false, kick: false } });
    expect(controlEnabled(flags, 'annotate.toggle')).toBe(false); // tile menu
    expect(controlEnabled(flags, 'annotate.start')).toBe(false); // voice command
    expect(controlEnabled(flags, 'recording')).toBe(false); // More menu slot
    expect(controlEnabled(flags, 'record')).toBe(false); // shortcut action
    expect(controlEnabled(flags, 'moderation.mute')).toBe(false);
    expect(controlEnabled(flags, 'moderation.kick')).toBe(false);
    expect(controlEnabled(flags, 'moderation.ban')).toBe(true);
    expect(controlEnabled(flags, 'mic')).toBe(true);
  });

  it('does not gate an id it does not know (including prototype names)', () => {
    expect(controlEnabled(parseButtons({ main: { mic: false } }), 'something.else')).toBe(true);
    expect(controlEnabled(parseButtons({ main: { mic: false } }), 'constructor')).toBe(true);
    expect(controlEnabled(parseButtons({ main: { mic: false } }), '__proto__')).toBe(true);
  });
});

describe('controlMap, filterControls, filterHandlers', () => {
  const flags = parseButtons({ main: { mic: false, screen: false, settings: false }, local: { zoom: false } });

  it('lists the controls that are off, for the dock and the shortcut layer', () => {
    expect(controlMap(flags)).toEqual({ mic: false, screen: false, settings: false, 'view.zoomIn': false, 'view.zoomOut': false });
    expect(controlMap(NO_BUTTON_FLAGS)).toEqual({});
  });

  it('filters tile menu items and keeps the identity of the array when nothing goes', () => {
    const items = [{ id: 'view.zoomIn' }, { id: 'view.focus' }, { id: 'view.zoomOut' }];
    expect(filterControls(items, flags).map((i) => i.id)).toEqual(['view.focus']);
    expect(filterControls(items, NO_BUTTON_FLAGS)).toBe(items);
  });

  it('removes the handlers of shortcut actions whose control is off', () => {
    const h = { mic: () => undefined, chat: () => undefined, settings: () => undefined };
    expect(Object.keys(filterHandlers(h, flags))).toEqual(['chat']);
  });
});

describe('tile ids that carry the tile', () => {
  it('reads the control before the colon', () => {
    const flags = parseButtons({ local: { snapshot: false }, main: { pip: false } });
    expect(controlEnabled(flags, 'snapshot:tile-1')).toBe(false);
    expect(controlEnabled(flags, 'pip:tile-1')).toBe(false);
    expect(controlEnabled(flags, 'fullscreen:tile-1')).toBe(true);
    expect(controlEnabled(flags, ':')).toBe(true);
  });
});

describe('gateTileMenu', () => {
  interface Item { id: string; separatorBefore?: boolean }
  const zoom: Item = { id: 'view.zoomIn' };
  const focus: Item = { id: 'view.focus' };
  const kick: Item = { id: 'moderation.kick', separatorBefore: true };
  const lists = new Map<string, readonly Item[] | undefined>([
    ['a', [focus, zoom]],
    ['b', [kick]],
    ['c', undefined],
  ]);
  const provider = (tile: string): readonly Item[] | undefined => lists.get(tile);

  it('is the provider itself when nothing is off', () => {
    expect(gateTileMenu(provider, NO_BUTTON_FLAGS)).toBe(provider);
  });

  it('removes the entries of controls that are off, and gives the same array again for the same source', () => {
    const gated = gateTileMenu(provider, parseButtons({ local: { zoom: false } }));
    expect(gated('a')).toEqual([focus]);
    expect(gated('a')).toBe(gated('a'));
    expect(gated('c')).toBeUndefined();
  });

  it('keeps the source array when no entry of it is off', () => {
    const gated = gateTileMenu(provider, parseButtons({ remote: { ban: false } }));
    expect(gated('a')).toBe(lists.get('a'));
  });

  it('gives undefined for a menu that is left empty, so that no empty menu button is drawn', () => {
    const gated = gateTileMenu(provider, parseButtons({ remote: { kick: false } }));
    expect(gated('b')).toBeUndefined();
  });

  it('takes the separator off an entry that now starts the menu', () => {
    const list: readonly Item[] = [{ id: 'view.focus' }, { id: 'moderation.kick', separatorBefore: true }];
    const gated = gateTileMenu(() => list, parseButtons({ local: { focus: false } }));
    expect(gated('x')).toEqual([{ id: 'moderation.kick', separatorBefore: false }]);
  });
});

describe('button flags store', () => {
  it('loads /buttons once', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(ok({ main: { mic: false } })));
    const store = createButtonFlagsStore();
    await Promise.all([store.load(fetchImpl as unknown as typeof fetch), store.load(fetchImpl as unknown as typeof fetch)]);
    await store.load(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('/buttons', expect.objectContaining({ credentials: 'same-origin' }));
    expect(store.getState()).toEqual({ status: 'ready', flags: { main: { mic: false } } });
  });

  it('keeps every control on when the request fails, and tries again later', async () => {
    const store = createButtonFlagsStore();
    await store.load(() => Promise.reject(new Error('offline')));
    expect(store.getState()).toEqual({ status: 'failed', flags: NO_BUTTON_FLAGS });
    await store.load(() => Promise.resolve(ok(false)));
    expect(store.getState()).toEqual({ status: 'ready', flags: NO_BUTTON_FLAGS });
  });
});
