import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { visibleSlots } from '../instrumenta';
import { PANEL_BREAKOUT } from './constants';
import { useBreakoutMoreSlot } from './MoreSlot';
import { resetBreakoutState, seedSelf, setState, stateOf } from './testing';

beforeEach(() => {
  resetBreakoutState();
});
afterEach(() => {
  cleanup();
  resetBreakoutState();
  resetI18n();
});

describe('useBreakoutMoreSlot: the breakout button is for managers', () => {
  it('is labelled "Breakout rooms", asks for the server feature, and opens the panel', () => {
    seedSelf('presenter');
    const { result } = renderHook(() => useBreakoutMoreSlot());
    expect(result.current).toMatchObject({ id: 'breakout', feature: 'breakout', label: 'Breakout rooms', visible: true });
    act(() => {
      result.current.onSelect();
    });
    expect(uiStore.getState().panels).toContain(PANEL_BREAKOUT);
  });

  it.each([
    ['host', true],
    ['presenter', true],
    ['guest', false],
  ] as const)('a %s sees it: %s (before the hub has said anything)', (role, visible) => {
    seedSelf(role);
    const { result } = renderHook(() => useBreakoutMoreSlot());
    expect(result.current.visible).toBe(visible);
  });

  it('the hub\'s own verdict wins once it has sent a state (a presenter of another room, a guest made manager)', () => {
    seedSelf('guest');
    const { result } = renderHook(() => useBreakoutMoreSlot());
    expect(result.current.visible).toBe(false);
    setState(stateOf({ isManager: true }));
    expect(result.current.visible).toBe(true);
    seedSelf('presenter');
    setState(stateOf({ isManager: false }));
    expect(result.current.visible).toBe(false);
  });

  it('the menu drops it for a guest, and while the server has the feature off or has not said (the menu rule)', () => {
    seedSelf('guest');
    const guest = renderHook(() => useBreakoutMoreSlot());
    const features = { breakout: true } as never;
    expect(visibleSlots([guest.result.current], {}, features)).toEqual([]);
    seedSelf('host');
    const host = renderHook(() => useBreakoutMoreSlot());
    expect(visibleSlots([host.result.current], {}, features)).toHaveLength(1);
    expect(visibleSlots([host.result.current], {}, { breakout: false } as never)).toEqual([]);
    expect(visibleSlots([host.result.current], {}, undefined)).toEqual([]);
    expect(visibleSlots([host.result.current], { breakout: false }, features)).toEqual([]); // the room's button flags
    roomStore.getState().resetRoom();
  });
});
