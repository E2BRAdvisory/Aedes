import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prefersReducedMotion, usePrefersReducedMotion } from './usePrefersReducedMotion';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubMatchMedia(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      get matches() {
        return matches;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    })),
  );
  return {
    listeners,
    set(next: boolean) {
      matches = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function Probe() {
  return <p>{usePrefersReducedMotion() ? 'reduced' : 'full'}</p>;
}

describe('usePrefersReducedMotion', () => {
  it('reads the media query and follows changes live', () => {
    const media = stubMatchMedia(false);
    render(<Probe />);
    expect(screen.getByText('full')).toBeTruthy();
    act(() => {
      media.set(true);
    });
    expect(screen.getByText('reduced')).toBeTruthy();
  });

  it('starts reduced when the user already asked for it', () => {
    stubMatchMedia(true);
    render(<Probe />);
    expect(screen.getByText('reduced')).toBeTruthy();
    expect(prefersReducedMotion()).toBe(true);
  });

  it('removes its listener on unmount', () => {
    const media = stubMatchMedia(false);
    const { unmount } = render(<Probe />);
    expect(media.listeners.size).toBe(1);
    unmount();
    expect(media.listeners.size).toBe(0);
  });

  it('falls back to full motion where matchMedia does not exist', () => {
    vi.stubGlobal('matchMedia', undefined);
    render(<Probe />);
    expect(screen.getByText('full')).toBeTruthy();
    expect(prefersReducedMotion()).toBe(false);
  });
});
