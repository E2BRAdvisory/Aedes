import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import type { TileDescriptor } from '../spatium/layout';
import { isAnnotating, startAnnotating, stopAnnotating, useAnnotateTileMenuItems } from './commands';

const screenTile: TileDescriptor = { id: 'p1:screen', peerId: 'p1', kind: 'screen', self: false };
const camTile: TileDescriptor = { id: 'p1:cam', peerId: 'p1', kind: 'cam', self: false };

beforeEach(() => {
  roomStore.setState({ selfPeerId: 'me' });
  collabStore.getState().reset();
});
afterEach(() => {
  collabStore.getState().reset();
});

describe('the annotation mode commands', () => {
  it('start turns the mode on for one screen and replaces another; stop turns it off', () => {
    startAnnotating('p1');
    expect(isAnnotating('p1')).toBe(true);
    expect(isAnnotating('p2')).toBe(false);
    startAnnotating('p2');
    expect(isAnnotating('p1')).toBe(false);
    expect(collabStore.getState().annotate).toMatchObject({ active: true, ownerPeerId: 'p2' });
    stopAnnotating();
    expect(collabStore.getState().annotate).toMatchObject({ active: false, ownerPeerId: null });
  });
});

describe('the tile menu entry', () => {
  it('only a screen tile has it; selecting it starts, then stops, the annotation of that screen', () => {
    const { result } = renderHook(() => useAnnotateTileMenuItems());
    expect(result.current(camTile)).toBeUndefined();
    const items = result.current(screenTile);
    expect(items?.map((i) => [i.id, i.label])).toEqual([['annotate.toggle', 'Annotate this screen']]);
    act(() => {
      items?.[0]?.onSelect();
    });
    expect(isAnnotating('p1')).toBe(true);
    expect(result.current(screenTile)?.[0]?.label).toBe('Stop annotating');
    act(() => {
      result.current(screenTile)?.[0]?.onSelect();
    });
    expect(isAnnotating('p1')).toBe(false);
  });

  it('the array keeps its identity while nothing changes (the grid memoises on it)', () => {
    const { result } = renderHook(() => useAnnotateTileMenuItems());
    expect(result.current(screenTile)).toBe(result.current(screenTile));
    const before = result.current(screenTile);
    act(() => {
      startAnnotating('p1');
    });
    expect(result.current(screenTile)).not.toBe(before);
  });

  it('the provider changes with the screen being annotated, so the grid asks again and the label is never stale', () => {
    const { result } = renderHook(() => useAnnotateTileMenuItems());
    const first = result.current;
    expect(first(screenTile)?.[0]?.label).toBe('Annotate this screen');
    act(() => {
      startAnnotating('p1'); // from the toolbar, a shortcut, another tile: not only from this menu
    });
    expect(result.current).not.toBe(first);
    expect(result.current(screenTile)?.[0]?.label).toBe('Stop annotating');
    act(() => {
      stopAnnotating();
    });
    expect(result.current(screenTile)?.[0]?.label).toBe('Annotate this screen');
  });

  it('nothing is offered outside a room', () => {
    roomStore.setState({ selfPeerId: null });
    const { result } = renderHook(() => useAnnotateTileMenuItems());
    expect(result.current(screenTile)).toBeUndefined();
  });
});
