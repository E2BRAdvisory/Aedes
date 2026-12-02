import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockCanvas2d } from '../../features/limen/canvasTesting';
import { resetI18n } from '../../i18n';
import { resetEffectsEnvironment, resetSnow, SNOW_KEY } from '../landingEffects';
import { flakeCount, RESIZE_DEBOUNCE_MS } from './LandingEffects';
import { Landing } from './Landing';

interface Env {
  reduced?: boolean;
  fine?: boolean;
  coarse?: boolean;
}

function environment(env: Env = {}): void {
  resetEffectsEnvironment();
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (q: string) =>
      ({
        matches:
          (q === '(prefers-reduced-motion: reduce)' && env.reduced === true) ||
          ((q === '(pointer: fine)' || q === '(hover: hover)') && env.fine !== false) ||
          (q === '(pointer: coarse)' && env.coarse === true),
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(8);
}

beforeEach(() => {
  localStorage.clear();
  resetSnow();
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetEffectsEnvironment();
  resetSnow();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Landing effects', () => {
  it('on a desktop with a mouse: the spotlight and the cursor light, aria-hidden and out of the pointer path', async () => {
    environment();
    render(<Landing />);
    const layer = await screen.findByTestId('landing-effects');
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(layer.querySelector('.ae-fx__spotlight')).not.toBeNull();
    expect(layer.querySelector('.ae-fx__cursor')).not.toBeNull();
    expect(layer.querySelector('canvas')).toBeNull(); // snow is off until the user asks
  });

  it('with prefers-reduced-motion: no layer at all and no snow switch, even in the season', async () => {
    environment({ reduced: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 2));
    render(<Landing />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('landing-effects')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Snow' })).toBeNull();
  });

  it('on a touch device: no layer and no snow switch', async () => {
    environment({ coarse: true, fine: false });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 2));
    render(<Landing />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('landing-effects')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Snow' })).toBeNull();
  });

  it('out of the season there is no snow switch', async () => {
    environment();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 6, 10));
    render(<Landing />);
    await screen.findByTestId('landing-effects');
    expect(screen.queryByRole('switch', { name: 'Snow' })).toBeNull();
  });

  it('in the season the snow switch is off by default, turns the snow on and remembers it', async () => {
    environment();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 2));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const calls = { clear: 0, arc: 0 };
    mockCanvas2d({ clearRect: () => calls.clear++, beginPath: () => undefined, arc: () => calls.arc++, fill: () => undefined });
    render(<Landing />);
    const snow = screen.getByRole('switch', { name: 'Snow' });
    expect(snow.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(SNOW_KEY)).toBeNull();
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(snow);
    expect(snow.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(SNOW_KEY)).toBe('1');
    await waitFor(() => {
      expect(document.querySelector('canvas.ae-fx__snow')).not.toBeNull();
    });
    await waitFor(() => {
      expect(frames.length).toBeGreaterThan(0);
    });
    // one frame draws the flakes
    act(() => {
      for (const cb of frames.splice(0)) cb(performance.now() + 16); // the cursor light's own frame (the click moved the pointer) and the snow's
    });
    expect(calls.clear).toBeGreaterThan(0);
    expect(calls.arc).toBeGreaterThanOrEqual(24);
  });

  it('the snow stops with the page: frame cancelled, resize and visibility listeners removed', async () => {
    environment();
    localStorage.setItem(SNOW_KEY, '1');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2027, 0, 5));
    vi.stubGlobal('requestAnimationFrame', () => 7);
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    mockCanvas2d({ clearRect: () => undefined, beginPath: () => undefined, arc: () => undefined, fill: () => undefined });
    const addWin = vi.spyOn(window, 'addEventListener');
    const removeWin = vi.spyOn(window, 'removeEventListener');
    const removeDoc = vi.spyOn(document, 'removeEventListener');
    const { unmount } = render(<Landing />);
    await waitFor(() => {
      expect(document.querySelector('canvas.ae-fx__snow')).not.toBeNull();
    });
    expect(addWin.mock.calls.some(([type]) => type === 'resize')).toBe(true);
    unmount();
    expect(cancel).toHaveBeenCalledWith(7);
    expect(removeWin.mock.calls.some(([type]) => type === 'resize')).toBe(true);
    expect(removeWin.mock.calls.some(([type]) => type === 'pointermove')).toBe(true);
    expect(removeDoc.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true);
  });

  it('the cursor light follows a mouse once per frame and ignores touch', async () => {
    environment();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    render(<Landing />);
    const layer = await screen.findByTestId('landing-effects');
    const cursor = layer.querySelector<HTMLElement>('.ae-fx__cursor');
    if (cursor === null) throw new Error('cursor layer');
    const move = (x: number, y: number, pointerType: string) => {
      const e = new Event('pointermove') as Event & { clientX: number; clientY: number; pointerType: string };
      Object.assign(e, { clientX: x, clientY: y, pointerType });
      window.dispatchEvent(e);
    };
    move(10, 20, 'touch');
    expect(frames).toHaveLength(0);
    move(100, 200, 'mouse');
    move(110, 210, 'mouse');
    expect(frames).toHaveLength(1); // two moves, one frame
    act(() => {
      frames.shift()?.(0);
    });
    expect(cursor.style.getPropertyValue('--ae-fx-x')).toBe('110px');
    expect(cursor.style.getPropertyValue('--ae-fx-y')).toBe('210px');
    expect(cursor.getAttribute('data-active')).toBe('true');
  });
});

describe('snow resize', () => {
  it('re-seeds once, after the resizing has settled, and not at all after unmount', async () => {
    environment();
    localStorage.setItem(SNOW_KEY, '1');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2027, 0, 5));
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    mockCanvas2d({ clearRect: () => undefined, beginPath: () => undefined, arc: () => undefined, fill: () => undefined });
    const style = vi.spyOn(window, 'getComputedStyle');
    const { unmount } = render(<Landing />);
    await vi.waitFor(() => {
      expect(document.querySelector('canvas.ae-fx__snow')).not.toBeNull();
    });
    const canvas = document.querySelector<HTMLCanvasElement>('canvas.ae-fx__snow');
    if (canvas === null) throw new Error('canvas');
    const seeded = style.mock.calls.length; // the colour is read once per (re)seed
    for (let i = 0; i < 30; i++) {
      window.innerWidth = 800 + i;
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(20);
    }
    expect(style.mock.calls.length).toBe(seeded); // 30 events within the quiet time: nothing yet
    expect(canvas.width).not.toBe(829);
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS);
    expect(canvas.width).toBe(829); // one re-seed, at the final size
    expect(style.mock.calls.length).toBe(seeded + 1);
    window.dispatchEvent(new Event('resize'));
    unmount();
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 2);
    expect(style.mock.calls.length).toBe(seeded + 1); // the pending re-seed died with the page
  });
});

describe('flakeCount', () => {
  it('is sparse: at least 24, at most 80, growing with the viewport', () => {
    expect(flakeCount(320, 400)).toBe(24);
    expect(flakeCount(1280, 800)).toBe(47);
    expect(flakeCount(3840, 2160)).toBe(80);
  });
});
