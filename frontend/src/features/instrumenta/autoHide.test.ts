import { describe, expect, it, vi } from 'vitest';

import { createAutoHide } from './autoHide';

function clock() {
  let now = 0;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  return {
    schedule: (fn: () => void, ms: number) => {
      id += 1;
      jobs.set(id, { at: now + ms, fn });
      return id;
    },
    cancel: (h: unknown) => void jobs.delete(h as number),
    advance(ms: number) {
      now += ms;
      for (const [k, j] of [...jobs]) {
        if (j.at <= now) {
          jobs.delete(k);
          j.fn();
        }
      }
    },
    pending: () => jobs.size,
  };
}

describe('createAutoHide', () => {
  it('hides after the delay and shows again on activity', () => {
    const c = clock();
    const changes: boolean[] = [];
    const a = createAutoHide({ delayMs: 1000, canHide: () => true, onChange: (h) => void changes.push(h), ...c });
    a.poke();
    c.advance(999);
    expect(changes).toEqual([]);
    c.advance(1);
    expect(changes).toEqual([true]);
    a.poke();
    expect(changes).toEqual([true, false]);
    a.dispose();
  });

  it('activity restarts the countdown', () => {
    const c = clock();
    const a = createAutoHide({ delayMs: 1000, canHide: () => true, onChange: () => undefined, ...c });
    a.poke();
    c.advance(800);
    a.poke();
    c.advance(800);
    expect(a.isHidden()).toBe(false);
    c.advance(200);
    expect(a.isHidden()).toBe(true);
  });

  it('never hides while canHide is false (menu open, focus inside) and retries', () => {
    const c = clock();
    let busy = true;
    const a = createAutoHide({ delayMs: 1000, canHide: () => !busy, onChange: () => undefined, ...c });
    a.poke();
    c.advance(5000);
    expect(a.isHidden()).toBe(false);
    busy = false;
    c.advance(1000);
    expect(a.isHidden()).toBe(true);
  });

  it('disabling shows the dock and stops the timer; dispose clears it', () => {
    const c = clock();
    const onChange = vi.fn();
    const a = createAutoHide({ delayMs: 1000, canHide: () => true, onChange, ...c });
    a.poke();
    c.advance(1000);
    a.setEnabled(false);
    expect(a.isHidden()).toBe(false);
    expect(c.pending()).toBe(0);
    a.poke();
    c.advance(5000);
    expect(a.isHidden()).toBe(false);
    a.setEnabled(true);
    expect(c.pending()).toBe(1);
    a.dispose();
    expect(c.pending()).toBe(0);
    a.poke();
    expect(c.pending()).toBe(0);
  });
});
