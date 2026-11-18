import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IceProbeHandle, IceProbeOutcome, IceProbeResult } from '../../app/services';
import { Connectivity } from './Connectivity';

const RESULT: IceProbeResult = { stunConfigured: true, turnConfigured: true, stun: true, turn: true, turnTransports: ['udp'], publicIp: '203.0.113.9', stunMs: 41, turnMs: 120, totalMs: 130, timedOut: false, relayOnly: false };

function fakeProbe() {
  let resolve: (o: IceProbeOutcome) => void = () => undefined;
  const cancel = vi.fn(() => { resolve({ kind: 'cancelled' }); });
  const handle: IceProbeHandle = { result: new Promise<IceProbeOutcome>((r) => { resolve = r; }), cancel };
  return { handle, cancel, resolve: (o: IceProbeOutcome) => { resolve(o); } };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Connectivity', () => {
  it('runs one test per click, disables the button meanwhile and shows the result', async () => {
    const p = fakeProbe();
    const start = vi.fn(() => p.handle);
    render(<Connectivity start={start} />);
    const button = screen.getByRole('button', { name: 'Start test' });
    await userEvent.click(button);
    expect(start).toHaveBeenCalledTimes(1);
    const busy = screen.getByRole<HTMLButtonElement>('button', { name: 'Testing…' });
    expect(busy.disabled).toBe(true);
    await userEvent.click(busy);
    expect(start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('Testing the connection');
    await act(async () => { p.resolve({ kind: 'done', result: RESULT }); await p.handle.result; });
    expect(screen.getByRole('status').textContent).toBe('Both servers answered.');
    expect(screen.getByText('203.0.113.9').className).toContain('conn__num');
    expect(screen.getByText('Reachable (relay)').className).toContain('conn__relay');
    expect(screen.getByText('UDP', { exact: false })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Test again' }).disabled).toBe(false);
  });

  it('TURN unreachable is an explicit failure in the danger colour', async () => {
    const p = fakeProbe();
    render(<Connectivity start={() => p.handle} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    await act(async () => { p.resolve({ kind: 'done', result: { ...RESULT, turn: false, turnMs: null, turnTransports: [], publicIp: null, timedOut: true } }); await p.handle.result; });
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('relay (TURN) server could not be reached');
    expect(status.querySelector('.conn__fail')).not.toBeNull();
    expect(screen.getByText('Unreachable').className).toContain('conn__fail');
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('401/403 offers the sign-in link, 429 the wait, anything else a generic message', async () => {
    const cases: [IceProbeOutcome, RegExp][] = [
      [{ kind: 'error', reason: 'auth' }, /Sign in to run this test/],
      [{ kind: 'error', reason: 'rate_limited', retryAfterSec: 42 }, /Try again in 42 s/],
      [{ kind: 'error', reason: 'rate_limited' }, /Try again later/],
      [{ kind: 'error', reason: 'server' }, /could not be completed/],
      [{ kind: 'error', reason: 'turn_disabled' }, /TURN is not configured on this server/],
      [{ kind: 'error', reason: 'timeout' }, /did not answer in time/],
      [{ kind: 'error', reason: 'unsupported' }, /cannot run the test/],
    ];
    for (const [outcome, text] of cases) {
      const p = fakeProbe();
      const { unmount } = render(<Connectivity start={() => p.handle} />);
      await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
      await act(async () => { p.resolve(outcome); await p.handle.result; });
      expect(screen.getByRole('status').textContent).toMatch(text);
      if (outcome.kind === 'error' && outcome.reason === 'auth') expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
      unmount();
    }
  });

  it('never shows credentials and cancels the probe on unmount', async () => {
    const p = fakeProbe();
    const { unmount, container } = render(<Connectivity start={() => p.handle} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect(container.textContent).not.toMatch(/credential|password|secret/i);
    unmount();
    expect(p.cancel).toHaveBeenCalledTimes(1);
  });

  it('a start() that throws ends in a generic error and can be retried', async () => {
    const start = vi.fn(() => { throw new Error('x'); });
    render(<Connectivity start={start} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect(screen.getByRole('status').textContent).toMatch(/could not be completed/);
    await userEvent.click(screen.getByRole('button', { name: 'Test again' }));
    expect(start).toHaveBeenCalledTimes(2);
  });
});

describe('Connectivity (more)', () => {
  it('does not invite a retry when TURN is disabled on the server', async () => {
    const p = fakeProbe();
    render(<Connectivity start={() => p.handle} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    await act(async () => { p.resolve({ kind: 'error', reason: 'turn_disabled' }); await p.handle.result; });
    expect(screen.getByRole('status').textContent).not.toMatch(/try again/i);
  });

  it('shows a neutral line when the server policy is relay-only', async () => {
    const p = fakeProbe();
    render(<Connectivity start={() => p.handle} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start test' }));
    await act(async () => { p.resolve({ kind: 'done', result: { ...RESULT, relayOnly: true } }); await p.handle.result; });
    expect(screen.getByText(/use only the relay/)).toBeTruthy();
  });

  it('two synchronous clicks start one probe', () => {
    const p = fakeProbe();
    const start = vi.fn(() => p.handle);
    render(<Connectivity start={start} />);
    const b = screen.getByRole('button', { name: 'Start test' });
    fireEvent.click(b);
    fireEvent.click(b);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('unmounting during the request aborts it', () => {
    let signal: AbortSignal | null = null;
    const fetchImpl = ((_u: string, init?: RequestInit) => { signal = init?.signal ?? null; return new Promise<Response>(() => undefined); }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);
    const { unmount } = render(<Connectivity />);
    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect((signal as AbortSignal | null)?.aborted).toBe(false);
    unmount();
    expect((signal as AbortSignal | null)?.aborted).toBe(true);
  });
});
