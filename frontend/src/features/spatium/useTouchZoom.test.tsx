import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { viewStore } from '../../store/viewStore';
import { useTouchZoom } from './useTouchZoom';

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  disconnected = false;
  constructor(private readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  fire(width: number, height: number): void {
    this.cb([{ contentRect: { width, height } } as ResizeObserverEntry], this);
  }
}

let rect = { width: 400, height: 300 };

function Probe({ enabled = true, tileId = 't' }: { enabled?: boolean; tileId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const zoom = useTouchZoom(ref, { tileId, enabled });
  return (
    <div ref={ref} data-testid="el">
      <button type="button">inner</button>
      <span data-testid="scale">{zoom.scale}</span>
      <button type="button" onClick={zoom.reset}>
        reset
      </button>
    </div>
  );
}

const el = () => screen.getByTestId('el');
const down = (id: number, x: number, y: number, target: Element = el()) => fireEvent.pointerDown(target, { pointerId: id, clientX: x, clientY: y });
const move = (id: number, x: number, y: number) => fireEvent.pointerMove(el(), { pointerId: id, clientX: x, clientY: y });
const up = (id: number) => fireEvent.pointerUp(el(), { pointerId: id });
const scaleVar = () => el().style.getPropertyValue('--sp-zoom');

/** Two fingers 100px apart around the centre of the 400x300 box, spread to `spread` px. */
function pinch(spread: number): void {
  down(1, 150, 150);
  down(2, 250, 150);
  move(1, 200 - spread / 2, 150);
  move(2, 200 + spread / 2, 150);
}

beforeEach(() => {
  rect = { width: 400, height: 300 };
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...rect, x: 0, y: 0, top: 0, left: 0, right: rect.width, bottom: rect.height, toJSON: () => ({}) }));
  viewStore.getState().resetRoom();
});
afterEach(cleanup);

describe('useTouchZoom', () => {
  it('leaves a fitted tile untouched: no style, touch-action left to pan, nothing observed', () => {
    render(<Probe />);
    expect(el().getAttribute('style')).toBeNull();
    expect(el().dataset['zoomable']).toBe('true');
    expect(el().dataset['zoomed']).toBe('false');
    expect(FakeResizeObserver.instances).toHaveLength(0);
  });

  it('pinches out to the scale of the spread and commits it on release', () => {
    render(<Probe />);
    pinch(250);
    expect(scaleVar()).toBe('2.5');
    expect(el().dataset['zoomed']).toBe('true');
    up(2);
    up(1);
    expect(viewStore.getState().zoom['t']).toBe(2.5);
    expect(screen.getByTestId('scale').textContent).toBe('2.5');
  });

  it('never goes past 6x', () => {
    render(<Probe />);
    pinch(2000);
    expect(Number(scaleVar())).toBe(6);
    up(2);
    up(1);
    expect(viewStore.getState().zoom['t']).toBe(6);
  });

  it('pans a zoomed tile with one pointer, bounded by the edges', () => {
    render(<Probe />);
    pinch(200); // 2x
    up(2);
    up(1);
    down(1, 200, 150);
    move(1, 260, 170);
    expect(el().style.getPropertyValue('--sp-pan-x')).toBe('60px');
    expect(el().style.getPropertyValue('--sp-pan-y')).toBe('20px');
    move(1, 2000, 2000);
    expect(el().style.getPropertyValue('--sp-pan-x')).toBe('200px'); // (2 - 1) / 2 of 400
    expect(el().style.getPropertyValue('--sp-pan-y')).toBe('150px');
    up(1);
  });

  it('does not pan a fitted tile and ignores presses on its own buttons', () => {
    render(<Probe />);
    down(1, 200, 150);
    move(1, 300, 150);
    up(1);
    expect(el().getAttribute('style')).toBeNull();
    pinch(200);
    up(2);
    up(1);
    const before = el().style.getPropertyValue('--sp-pan-x');
    down(1, 200, 150, screen.getByText('inner'));
    move(1, 300, 150);
    expect(el().style.getPropertyValue('--sp-pan-x')).toBe(before);
  });

  it('follows the store (menu zoom in / out) and goes back to a clean element on reset', () => {
    render(<Probe />);
    act(() => {
      viewStore.getState().setZoom('t', 1.25);
    });
    expect(scaleVar()).toBe('1.25');
    act(() => {
      viewStore.getState().setZoom('t', 1);
    });
    expect(el().getAttribute('style')).toBeNull();
    act(() => {
      viewStore.getState().setZoom('t', 3);
    });
    fireEvent.click(screen.getByText('reset'));
    expect(viewStore.getState().zoom['t']).toBeUndefined();
    expect(el().dataset['zoomed']).toBe('false');
  });

  it('keeps the zoom when only the height changes and resets it when the width changes', () => {
    render(<Probe />);
    act(() => {
      viewStore.getState().setZoom('t', 3);
    });
    const observer = FakeResizeObserver.instances.at(-1);
    expect(observer).toBeDefined();
    act(() => {
      observer?.fire(400, 180); // soft keyboard: the height shrinks
    });
    expect(viewStore.getState().zoom['t']).toBe(3);
    act(() => {
      observer?.fire(180, 400); // rotation: the width changes
    });
    expect(viewStore.getState().zoom['t']).toBeUndefined();
    expect(el().getAttribute('style')).toBeNull();
  });

  it('forgets a cancelled pinch: the surviving finger neither zooms nor resumes it', () => {
    render(<Probe />);
    down(1, 150, 150);
    down(2, 250, 150);
    fireEvent.pointerCancel(el(), { pointerId: 1 });
    move(2, 400, 150);
    expect(el().getAttribute('style')).toBeNull();
    down(3, 100, 150); // a new finger starts a fresh pinch from the current positions
    move(3, 0, 150);
    expect(Number(scaleVar())).toBeGreaterThan(1);
    expect(viewStore.getState().zoom['t']).toBeUndefined(); // committed only on release
  });

  it('treats a lost pointer capture as the end of the gesture', () => {
    render(<Probe />);
    down(1, 150, 150);
    down(2, 250, 150);
    // happy-dom's plain Event has no pointerId: define it as the browser's PointerEvent does
    const lost = new Event('lostpointercapture');
    Object.defineProperty(lost, 'pointerId', { value: 1 });
    act(() => {
      el().dispatchEvent(lost);
    });
    move(2, 400, 150);
    expect(el().getAttribute('style')).toBeNull();
  });

  it('zooms with ctrl+wheel only, leaving plain wheel scrolling alone', () => {
    render(<Probe />);
    const plain = fireEvent.wheel(el(), { deltaY: -100 });
    expect(plain).toBe(true);
    expect(viewStore.getState().zoom['t']).toBeUndefined();
    const seen: boolean[] = [];
    el().addEventListener('wheel', (event) => seen.push(event.defaultPrevented)); // runs after the hook's listener
    // happy-dom drops ctrlKey / client coordinates from the WheelEvent init: define them on the event itself
    const wheel = new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries({ ctrlKey: true, clientX: 200, clientY: 150 })) Object.defineProperty(wheel, key, { value });
    act(() => {
      el().dispatchEvent(wheel);
    });
    expect(seen).toEqual([true]); // preventDefault: the browser page zoom does not take over
    expect(viewStore.getState().zoom['t']).toBeGreaterThan(1);
  });

  it('removes every listener and observer on unmount', () => {
    const add = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    const remove = vi.spyOn(HTMLElement.prototype, 'removeEventListener');
    const { unmount } = render(<Probe />);
    act(() => {
      viewStore.getState().setZoom('t', 2);
    });
    unmount();
    const names = (spy: typeof add) => spy.mock.calls.map((c) => c[0]).sort();
    expect(names(remove)).toEqual(expect.arrayContaining(['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']));
    const hookWheel = (spy: typeof add) => spy.mock.calls.filter((c) => c[0] === 'wheel' && typeof c[1] === 'function' && c[1].name === 'onWheel');
    expect(hookWheel(add).length).toBeGreaterThan(0);
    expect(hookWheel(remove)).toHaveLength(hookWheel(add).length);
    expect(FakeResizeObserver.instances.every((o) => o.disconnected)).toBe(true);
  });

  it('is inert on a tile that is not zoomable until a menu zoom makes it pannable', () => {
    render(<Probe enabled={false} />);
    expect(el().dataset['zoomable']).toBe('false');
    pinch(250);
    expect(el().getAttribute('style')).toBeNull();
    act(() => {
      viewStore.getState().setZoom('t', 2);
    });
    expect(el().dataset['zoomable']).toBe('true');
  });
});
