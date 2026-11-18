import { beforeEach, describe, expect, it } from 'vitest';

import { resetRoomScopedStores } from './bindings';
import { createViewStore, viewStore, ZOOM_MAX } from './viewStore';

let store = createViewStore();
beforeEach(() => {
  store = createViewStore();
});

describe('viewStore', () => {
  it('starts neutral and keeps nothing in storage (session state)', () => {
    expect(store.getState()).toMatchObject({ focusedTile: null, hideSelf: false, zoom: {}, pipCorner: 'br' });
    expect(globalThis.localStorage.getItem('aedes:view:v1')).toBeNull();
  });

  it('clamps zoom to 6x and drops the entry at 1x', () => {
    store.getState().setZoom('a:screen', 9);
    expect(store.getState().zoom).toEqual({ 'a:screen': ZOOM_MAX });
    store.getState().setZoom('a:screen', 1);
    expect(store.getState().zoom).toEqual({});
    store.getState().setZoom('a:screen', Number.NaN);
    expect(store.getState().zoom).toEqual({});
  });

  it('prunes focus and zoom of tiles that vanished, and nothing else', () => {
    store.getState().setZoom('a:cam', 2);
    store.getState().setZoom('b:cam', 3);
    store.getState().focus('a:cam');
    store.getState().setHideSelf(true);
    store.getState().setPipCorner('tl');
    store.getState().pruneTiles(['b:cam']);
    expect(store.getState()).toMatchObject({ focusedTile: null, zoom: { 'b:cam': 3 }, hideSelf: true, pipCorner: 'tl' });
    const before = store.getState();
    store.getState().pruneTiles(['b:cam']);
    expect(store.getState()).toBe(before);
  });

  it('resets everything for a new room', () => {
    store.getState().focus('a:cam');
    store.getState().setHideSelf(true);
    store.getState().setZoom('a:cam', 2);
    store.getState().setPipCorner('tl');
    store.getState().resetRoom();
    expect(store.getState()).toMatchObject({ focusedTile: null, hideSelf: false, zoom: {}, pipCorner: 'br' });
  });

  it('is cleared with the other room-scoped stores (room change, leave, reconnect to another room)', () => {
    viewStore.getState().focus('a:cam');
    viewStore.getState().setHideSelf(true);
    resetRoomScopedStores({ keepRoom: true });
    expect(viewStore.getState()).toMatchObject({ focusedTile: null, hideSelf: false, zoom: {} });
  });
});
