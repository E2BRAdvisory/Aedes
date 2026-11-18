import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setMeshCommands } from '../../app/services';
import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { announcer } from '../../ui/announcer';
import { IceStatus } from './IceStatus';
import { addPair, resetLimenState, seedLimen } from './limenTesting';

beforeEach(() => {
  resetLimenState();
  announcer.clear();
});
afterEach(() => {
  cleanup();
  resetI18n();
  setMeshCommands(null);
});

const kind = (container: HTMLElement) => container.querySelector('.ae-ice')?.getAttribute('data-kind');

describe('IceStatus', () => {
  it('alone in the room: neutral text', () => {
    seedLimen();
    const { container } = render(<IceStatus />);
    expect(kind(container)).toBe('alone');
    expect(screen.getByRole('status').textContent).toBe('No one else yet');
  });

  it('before the join completes it says Connecting…', () => {
    seedLimen('connecting');
    render(<IceStatus />);
    expect(screen.getByRole('status').textContent).toBe('Connecting…');
  });

  it('direct pairs: P2P Direct with the median RTT, numbers in a mono span', () => {
    seedLimen();
    addPair('a', 'connected', 'direct', 10);
    addPair('b', 'connected', 'direct', 30);
    addPair('c', 'completed', 'direct', 20);
    const { container } = render(<IceStatus />);
    expect(kind(container)).toBe('direct');
    expect(screen.getByRole('status').textContent).toBe('P2P Direct');
    expect(container.querySelector('.ae-ice__text')?.textContent).toBe('P2P Direct (20 ms)');
    expect(screen.getByRole('group').getAttribute('aria-label')).toBe('P2P Direct (20 ms)');
    expect(container.querySelector('.ae-ice__num')?.textContent).toContain('(20 ms)');
  });

  it('relayed pairs: Relayed (k/N), and the status updates live', () => {
    seedLimen();
    addPair('a', 'connected', 'direct', 10);
    const { container } = render(<IceStatus />);
    expect(kind(container)).toBe('direct');
    addPair('b', 'connected', 'relayed', 80);
    expect(kind(container)).toBe('relayed');
    expect(screen.getByRole('status').textContent).toBe('Relayed');
    expect(container.querySelector('.ae-ice__text')?.textContent).toBe('Relayed (1/2)');
  });

  it('a pair that is still checking reads Connecting… when it is the only one', () => {
    seedLimen();
    addPair('a', 'checking', 'unknown');
    render(<IceStatus />);
    expect(screen.getByRole('status').textContent).toBe('Connecting…');
  });

  it('failure is an alert with a retry that targets only the failed pairs and announces', async () => {
    const retryPeer = vi.fn();
    setMeshCommands({ retryPeer, resyncAll: () => undefined, trackPort: () => undefined });
    seedLimen();
    addPair('ok', 'connected', 'direct', 10);
    addPair('bad1', 'failed', 'unknown', undefined, true);
    addPair('bad2', 'failed', 'unknown', undefined, true);
    const { container } = render(<IceStatus />);
    expect(kind(container)).toBe('failed');
    expect(screen.getByRole('alert').textContent).toBe('Connection failed');
    expect(screen.getByRole('status').textContent).toBe('');
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' });
    await userEvent.click(retry);
    expect(document.activeElement).toBe(retry); // keyboard focus is kept during the cooldown
    await userEvent.click(retry); // repeated clicks while cooling down do nothing
    expect(retryPeer).toHaveBeenCalledTimes(2);
    expect(retryPeer.mock.calls.map((c) => String(c[0])).sort()).toEqual(['bad1', 'bad2']);
    expect(announcer.getSnapshot().polite.message).toBe('Retrying the connection');
  });

  it('the live region does not change for 10 RTT updates without a state change, and the header does not re-render', () => {
    seedLimen();
    addPair('a', 'connected', 'direct', 10);
    render(<IceStatus />);
    const status = screen.getByRole('status');
    const seen: string[] = [];
    const mo = new MutationObserver((r) => {
      for (const m of r) seen.push(m.type);
    });
    mo.observe(status, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 10; i++) addPair('a', 'connected', 'direct', 11 + i);
    expect(status.textContent).toBe('P2P Direct');
    expect(mo.takeRecords()).toEqual([]);
    expect(seen).toEqual([]);
    expect(screen.getByRole('group').getAttribute('aria-label')).toBe('P2P Direct (20 ms)');
    mo.disconnect();
  });

  it('a prolonged disconnection reads Reconnecting media… (neutral)', () => {
    seedLimen();
    addPair('a', 'disconnected', 'unknown');
    const { container } = render(<IceStatus />);
    expect(kind(container)).toBe('reconnecting');
    expect(screen.getByRole('status').textContent).toBe('Reconnecting media…');
  });

  it('the retry button is enabled again after the cooldown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setMeshCommands({ retryPeer: vi.fn(), resyncAll: () => undefined, trackPort: () => undefined });
    seedLimen();
    addPair('bad', 'failed', 'unknown', undefined, true);
    render(<IceStatus retryCooldownMs={1000} />);
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' });
    await userEvent.click(retry);
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(retry);
    act(() => {
      vi.advanceTimersByTime(1100);
    });
    expect(retry.getAttribute('aria-disabled')).toBeNull();
    vi.useRealTimers();
  });

  it('no retry button without a failure; the pair leaving clears the failure', () => {
    seedLimen();
    addPair('bad', 'failed', 'unknown', undefined, true);
    const { container } = render(<IceStatus />);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeNull();
    act(() => {
      peersStore.getState().removePeer('bad');
    });
    expect(kind(container)).toBe('alone');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('is focusable for its tooltip (keyboard) and keeps the state written out', () => {
    seedLimen();
    addPair('a', 'connected', 'relayed', 90);
    const { container } = render(<IceStatus />);
    expect(container.querySelector('.ae-ice__chip')?.getAttribute('tabindex')).toBe('0');
    expect(screen.getByRole('group').getAttribute('aria-label')).toBe('Relayed (1/1)');
  });
});
