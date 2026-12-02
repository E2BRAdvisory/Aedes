import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useMediaQuery } from './useMediaQuery';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stub(matches: boolean) {
  const listeners = new Set<() => void>();
  const state = { matches };
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return state.matches;
    },
    media: query,
    addEventListener: (_t: string, l: () => void) => listeners.add(l),
    removeEventListener: (_t: string, l: () => void) => listeners.delete(l),
  }));
  return {
    listeners,
    set(value: boolean) {
      state.matches = value;
      for (const l of [...listeners]) l();
    },
  };
}

describe('useMediaQuery', () => {
  it('follows the query and removes its listener on unmount', () => {
    const mq = stub(false);
    const view = renderHook(() => useMediaQuery('(max-width: 640px)'));
    expect(view.result.current).toBe(false);
    act(() => {
      mq.set(true);
    });
    expect(view.result.current).toBe(true);
    view.unmount();
    expect(mq.listeners.size).toBe(0);
  });

  it('is false where matchMedia does not exist', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(renderHook(() => useMediaQuery('(max-width: 640px)')).result.current).toBe(false);
  });
});
