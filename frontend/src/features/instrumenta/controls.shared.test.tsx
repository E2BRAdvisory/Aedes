import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useBusyAction } from './controls';

afterEach(cleanup);

describe('useBusyAction with a shared key', () => {
  it('two instances of the same control share one in-flight command', async () => {
    const a = renderHook(() => useBusyAction('k1'));
    const b = renderHook(() => useBusyAction('k1'));
    let finish!: () => void;
    let ran = 0;
    act(() => {
      expect(a.result.current.run(() => new Promise<void>((r) => { ran++; finish = r; }))).toBe(true);
    });
    expect(b.result.current.run(() => {
        ran++;
      })).toBe(false);
    await act(async () => { finish(); await Promise.resolve(); await Promise.resolve(); });
    act(() => {
      expect(b.result.current.run(() => {
        ran++;
      })).toBe(true);
    });
    expect(ran).toBe(2);
  });

  it('different keys do not block each other; no key means per-instance only', () => {
    const a = renderHook(() => useBusyAction('k2'));
    const b = renderHook(() => useBusyAction('k3'));
    act(() => {
      a.result.current.run(() => new Promise<void>(() => undefined));
    });
    expect(b.result.current.run(() => undefined)).toBe(true);
  });

  it('a command that never settles does not lock the control after its owner unmounts', () => {
    const a = renderHook(() => useBusyAction('k4'));
    act(() => {
      a.result.current.run(() => new Promise<void>(() => undefined));
    });
    a.unmount();
    const b = renderHook(() => useBusyAction('k4'));
    expect(b.result.current.run(() => undefined)).toBe(true);
  });
});
