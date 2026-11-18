import { readFileSync } from 'node:fs';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { viewStore } from '../../store/viewStore';
import { announcer } from '../../ui';
import { pipPosition, pipSize } from './layouts';
import { ScreenCameraLayout } from './ScreenCameraLayout';
import { ScreenStage } from './ScreenStage';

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

const stage = { width: 1000, height: 600 };
let pipAt = { x: 0, y: 0 };

function rectOf(element: Element): DOMRect {
  const isPip = element.classList.contains('sp-pip');
  const r = isPip ? { left: pipAt.x, top: pipAt.y, width: 250, height: 141 } : { left: 0, top: 0, width: stage.width, height: stage.height };
  return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => ({}) };
}

beforeEach(() => {
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return rectOf(this);
  });
  viewStore.getState().resetRoom();
  announcer.clear();
});
afterEach(() => {
  cleanup();
  resetI18n();
});

const pip = () => screen.getByTestId('sp-pip');
const vars = () => ({ x: pip().style.getPropertyValue('--sp-pip-x'), y: pip().style.getPropertyValue('--sp-pip-y') });

function renderPip() {
  return render(<ScreenCameraLayout mode="pip" screen={<div data-testid="screen">screen</div>} camera={<div data-testid="camera">camera</div>} />);
}

describe('ScreenCameraLayout: pip', () => {
  it('docks the camera in the remembered corner at a quarter of the stage', () => {
    renderPip();
    const size = pipSize(stage);
    const at = pipPosition('br', stage, size);
    expect(vars()).toEqual({ x: `${at.x}px`, y: `${at.y}px` });
    expect(pip().style.getPropertyValue('--sp-pip-w')).toBe(`${size.width}px`);
    expect(pip().dataset['corner']).toBe('br');
    expect(screen.getByTestId('screen')).toBeTruthy();
    expect(pip().contains(screen.getByTestId('camera'))).toBe(true);
  });

  it('drags with pointer capture and snaps to the nearest corner on release', () => {
    renderPip();
    pipAt = pipPosition('br', stage, pipSize(stage));
    const capture = vi.fn();
    pip().setPointerCapture = capture;
    fireEvent.pointerDown(pip(), { pointerId: 7, clientX: 800, clientY: 500, button: 0 });
    expect(capture).toHaveBeenCalledWith(7);
    expect(pip().dataset['dragging']).toBe('true');
    fireEvent.pointerMove(pip(), { pointerId: 7, clientX: 100, clientY: 480 }); // far left, same height
    expect(vars().x).toBe('38px'); // 738 - 700: follows the pointer while it moves, free of the corners
    fireEvent.pointerUp(pip(), { pointerId: 7, clientX: 100, clientY: 480 });
    expect(viewStore.getState().pipCorner).toBe('bl');
    expect(pip().dataset['dragging']).toBe('false');
    expect(vars()).toEqual({ x: '12px', y: '447px' });
  });

  it('snaps back into place when dropped on the same corner (no store change, still re-docked)', () => {
    renderPip();
    pipAt = pipPosition('br', stage, pipSize(stage));
    fireEvent.pointerDown(pip(), { pointerId: 1, clientX: 800, clientY: 500, button: 0 });
    fireEvent.pointerMove(pip(), { pointerId: 1, clientX: 790, clientY: 480 });
    fireEvent.pointerUp(pip(), { pointerId: 1, clientX: 790, clientY: 480 });
    expect(viewStore.getState().pipCorner).toBe('br');
    expect(vars()).toEqual({ x: '738px', y: '447px' });
  });

  it('keeps a free drag inside the stage', () => {
    renderPip();
    pipAt = pipPosition('br', stage, pipSize(stage));
    fireEvent.pointerDown(pip(), { pointerId: 1, clientX: 800, clientY: 500, button: 0 });
    fireEvent.pointerMove(pip(), { pointerId: 1, clientX: -5000, clientY: -5000 });
    expect(vars()).toEqual({ x: '12px', y: '12px' });
    fireEvent.pointerCancel(pip(), { pointerId: 1, clientX: -5000, clientY: -5000 });
    expect(viewStore.getState().pipCorner).toBe('tl');
  });

  it('ignores a press on the tile buttons (menu) but drags from the handle', () => {
    render(
      <ScreenCameraLayout
        mode="pip"
        screen={<div>s</div>}
        camera={
          <div>
            <button type="button">menu</button>
          </div>
        }
      />,
    );
    pipAt = pipPosition('br', stage, pipSize(stage));
    fireEvent.pointerDown(screen.getByText('menu'), { pointerId: 1, clientX: 800, clientY: 500, button: 0 });
    expect(pip().dataset['dragging']).toBe('false');
    fireEvent.pointerDown(screen.getByRole('button', { name: /Move the camera preview/ }), { pointerId: 2, clientX: 800, clientY: 500, button: 0 });
    expect(pip().dataset['dragging']).toBe('true');
  });

  it('moves with the arrow keys to the neighbouring corner and announces it', () => {
    renderPip();
    const handle = screen.getByRole('button', { name: /Move the camera preview/ });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(viewStore.getState().pipCorner).toBe('bl');
    expect(vars()).toEqual({ x: '12px', y: '447px' });
    expect(announcer.getSnapshot().polite.message).toBe('Camera moved to the bottom left');
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(viewStore.getState().pipCorner).toBe('tl');
    expect(announcer.getSnapshot().polite.message).toBe('Camera moved to the top left');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' }); // at the edge: nothing happens
    expect(viewStore.getState().pipCorner).toBe('tl');
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(viewStore.getState().pipCorner).toBe('tl');
  });

  it('re-docks when the stage is resized (rotation) and disconnects its observer on unmount', () => {
    const { unmount } = renderPip();
    act(() => {
      FakeResizeObserver.instances.at(-1)?.fire(500, 900);
    });
    const next = { width: 500, height: 900 };
    const at = pipPosition('br', next, pipSize(next));
    expect(vars()).toEqual({ x: `${at.x}px`, y: `${at.y}px` });
    unmount();
    expect(FakeResizeObserver.instances.every((o) => o.disconnected)).toBe(true);
  });

  it('flags reduced motion so that the snap does not animate', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined }));
    renderPip();
    expect(pip().dataset['reducedMotion']).toBe('true');
    vi.unstubAllGlobals();
  });
});

describe('ScreenCameraLayout: RTL (corners are physical)', () => {
  afterEach(() => {
    document.documentElement.dir = '';
  });

  it('anchors the pip with physical left/top in the stylesheet (no logical inset: it would start from the right edge)', () => {
    const css = readFileSync(`${import.meta.dirname}/Spatium.css`, 'utf8');
    const block = /\n\.sp-pip \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(block).toMatch(/left:\s*0/);
    expect(block).toMatch(/top:\s*0/);
    expect(block).not.toMatch(/inset-inline|inset-block|inset:/);
  });

  it('docks, drags, snaps and announces in physical terms under dir=rtl', () => {
    document.documentElement.dir = 'rtl';
    renderPip();
    const size = pipSize(stage);
    const br = pipPosition('br', stage, size);
    expect(vars()).toEqual({ x: `${br.x}px`, y: `${br.y}px` }); // same numbers as in LTR: bottom RIGHT is x=738
    pipAt = br;
    fireEvent.pointerDown(pip(), { pointerId: 3, clientX: 800, clientY: 500, button: 0 });
    fireEvent.pointerMove(pip(), { pointerId: 3, clientX: 100, clientY: 480 });
    fireEvent.pointerUp(pip(), { pointerId: 3, clientX: 100, clientY: 480 });
    expect(viewStore.getState().pipCorner).toBe('bl');
    expect(vars()).toEqual({ x: '12px', y: '447px' });
    const handle = screen.getByRole('button', { name: /Move the camera preview/ });
    fireEvent.keyDown(handle, { key: 'ArrowRight' }); // physically to the right, even in RTL
    expect(viewStore.getState().pipCorner).toBe('br');
    expect(announcer.getSnapshot().polite.message).toBe('Camera moved to the bottom right');
    expect(vars().x).toBe(`${br.x}px`);
  });
});

describe('ScreenCameraLayout: split', () => {
  it('lays the camera beside a wide screen and under a tall one', () => {
    render(<ScreenCameraLayout mode="split" screen={<div>s</div>} camera={<div>c</div>} />);
    const split = screen.getByTestId('sp-split');
    expect(split.dataset['direction']).toBe('row');
    act(() => {
      FakeResizeObserver.instances.at(-1)?.fire(500, 900);
    });
    expect(split.dataset['direction']).toBe('column');
  });
});

describe('ScreenStage (mobile)', () => {
  it('shows the screen with the thumbnails under it in portrait and beside it in landscape', () => {
    render(<ScreenStage stage={<div data-testid="main">screen</div>} strip={<div data-testid="thumb">cam</div>} />);
    const root = screen.getByTestId('sp-screen-stage');
    expect(root.dataset['edge']).toBe('right'); // the mocked box is 1000x600 (landscape)
    act(() => {
      FakeResizeObserver.instances.at(-1)?.fire(390, 700);
    });
    expect(root.dataset['edge']).toBe('bottom');
    expect(screen.getByRole('group', { name: 'Participants' }).contains(screen.getByTestId('thumb'))).toBe(true);
    expect(root.querySelector('.sp-screen-stage__main')?.contains(screen.getByTestId('main'))).toBe(true);
  });
});
