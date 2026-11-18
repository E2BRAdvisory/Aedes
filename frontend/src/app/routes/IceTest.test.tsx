import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setConnectivityTestStarter, startConnectivityTest, type IceProbeHandle, type IceProbeOutcome } from '../services';
import { matchRoute } from '../navigation';
import { Router } from '../router';
import { IceTest } from './IceTest';

function probe() {
  let resolve: (o: IceProbeOutcome) => void = () => undefined;
  const cancel = vi.fn(() => { resolve({ kind: 'cancelled' }); });
  const handle: IceProbeHandle = { result: new Promise<IceProbeOutcome>((r) => { resolve = r; }), cancel };
  return { handle, cancel, resolve: (o: IceProbeOutcome) => { resolve(o); } };
}

afterEach(() => {
  cleanup();
  setConnectivityTestStarter(null);
  window.history.replaceState(null, '', '/');
});

describe('/icetest', () => {
  it('is a real route, not the "pending" page', () => {
    expect(matchRoute('/icetest')).toEqual({ name: 'icetest' });
    window.history.replaceState(null, '', '/icetest');
    render(<Router />);
    expect(screen.getByRole('heading', { level: 1, name: 'Connection test' })).toBeTruthy();
  });

  it('makes no request before the click', () => {
    const starter = vi.fn(() => probe().handle);
    setConnectivityTestStarter(starter);
    render(<IceTest />);
    expect(starter).not.toHaveBeenCalled();
  });

  it('anonymous refusal (401/403) points to the sign-in page; one attempt per click, no loop', async () => {
    const p = probe();
    const starter = vi.fn(() => p.handle);
    setConnectivityTestStarter(starter);
    render(<IceTest />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    await act(async () => { p.resolve({ kind: 'error', reason: 'auth' }); await p.handle.result; });
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
    await new Promise((r) => setTimeout(r, 20));
    expect(starter).toHaveBeenCalledTimes(1);
  });

  it('a second test cancels the first (one probe at a time) and navigating away cancels the running one', async () => {
    const a = probe();
    const b = probe();
    const queue = [a, b];
    setConnectivityTestStarter(() => {
      const next = queue.shift();
      if (next === undefined) throw new Error('empty');
      return next.handle;
    });
    startConnectivityTest();
    startConnectivityTest();
    expect(a.cancel).toHaveBeenCalledTimes(1);
    expect(b.cancel).not.toHaveBeenCalled();
    const c = probe();
    setConnectivityTestStarter(() => c.handle);
    const { unmount } = render(<IceTest />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    unmount();
    expect(c.cancel).toHaveBeenCalled();
  });
});
