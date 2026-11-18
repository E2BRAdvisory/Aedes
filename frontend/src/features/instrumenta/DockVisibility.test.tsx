import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsStore } from '../../store/settingsStore';
import { DockVisibility } from './DockVisibility';

interface Job {
  at: number;
  fn: () => void;
}
let now = 0;
let jobs: Map<number, Job>;
let next = 0;
const schedule = (fn: () => void, ms: number): unknown => {
  next += 1;
  jobs.set(next, { at: now + ms, fn });
  return next;
};
const cancel = (h: unknown): void => void jobs.delete(h as number);
const advance = (ms: number): void => {
  act(() => {
    now += ms;
    for (const [k, j] of [...jobs]) {
      if (j.at <= now) {
        jobs.delete(k);
        j.fn();
      }
    }
  });
};

beforeEach(() => {
  now = 0;
  next = 0;
  jobs = new Map();
  settingsStore.getState().resetAll();
});
afterEach(cleanup);

const mount = () =>
  render(
    <DockVisibility delayMs={1000} schedule={schedule} cancel={cancel}>
      <button data-testid="b">x</button>
      <div role="menu" hidden data-testid="menu" />
    </DockVisibility>,
  );
const wrap = (view: ReturnType<typeof mount>) => view.container.firstElementChild as HTMLElement;

describe('DockVisibility', () => {
  it('hides after the idle delay (auto-hide is the default) and exposes the position', () => {
    const view = mount();
    expect(wrap(view).getAttribute('data-position')).toBe('bottom');
    advance(1000);
    expect(wrap(view).getAttribute('data-hidden')).toBe('true');
  });

  it('keep buttons visible: never hidden', () => {
    settingsStore.getState().set('keepButtonsVisible', true);
    const view = mount();
    advance(10_000);
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
  });

  it('toggling the setting at runtime shows the dock and stops the timer', () => {
    const view = mount();
    advance(1000);
    act(() => { settingsStore.getState().set('keepButtonsVisible', true); });
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    advance(10_000);
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
  });

  it('comes back with pointer movement, a touch and a key press', () => {
    const view = mount();
    for (const reveal of [() => fireEvent.pointerMove(document.body), () => fireEvent.touchStart(document.body), () => fireEvent.keyDown(document.body, { key: 'Shift' })]) {
      advance(1000);
      expect(wrap(view).getAttribute('data-hidden')).toBe('true');
      reveal();
      expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    }
  });

  it('keyboard focus inside the dock shows it and keeps it shown while focus stays', () => {
    const view = mount();
    advance(1000);
    act(() => {
      screen.getByTestId('b').focus();
    });
    fireEvent.focusIn(screen.getByTestId('b')); // in case the DOM implementation does not dispatch focusin on focus()
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    advance(5000);
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    act(() => {
      screen.getByTestId('b').blur();
    });
    advance(1000);
    expect(wrap(view).getAttribute('data-hidden')).toBe('true');
  });

  it('does not hide while the pointer is over it', () => {
    const view = mount();
    fireEvent.pointerEnter(wrap(view));
    advance(5000);
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    fireEvent.pointerLeave(wrap(view));
    advance(1000);
    expect(wrap(view).getAttribute('data-hidden')).toBe('true');
  });

  it('does not hide while a menu is open, then hides once it closes', () => {
    const view = mount();
    const menu = screen.getByTestId('menu');
    menu.hidden = false;
    advance(5000);
    expect(wrap(view).getAttribute('data-hidden')).toBeNull();
    menu.remove();
    advance(1000);
    expect(wrap(view).getAttribute('data-hidden')).toBe('true');
  });

  it('follows the position setting', () => {
    settingsStore.getState().set('barPosition', 'top');
    const view = mount();
    expect(wrap(view).getAttribute('data-position')).toBe('top');
  });

  it('unmount clears the timer and removes the document listeners', () => {
    const view = mount();
    expect(jobs.size).toBe(1);
    view.unmount();
    expect(jobs.size).toBe(0);
    fireEvent.pointerMove(document.body);
    expect(jobs.size).toBe(0);
  });
});
