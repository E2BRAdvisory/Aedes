import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { syncLocation } from '../navigation';
import { Router } from '../router';
import type { ActiveRoomsApi, ActiveRoomsResult } from '../pagesApi';
import { setActiveRoomsApi } from '../services';
import { ActiveRooms, filterRooms } from './ActiveRooms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ok = (rooms: { id: string; peers: number }[], total = rooms.length, received = rooms.length): ActiveRoomsResult => ({ ok: true, rooms, received, total });

function stub(...answers: (ActiveRoomsResult | Promise<ActiveRoomsResult>)[]) {
  const list = vi.fn<ActiveRoomsApi['list']>(() => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    return Promise.resolve(next ?? { ok: false, reason: 'error' });
  });
  setActiveRoomsApi({ list });
  return list;
}
const settle = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  window.history.replaceState(null, '', '/activeRooms');
});
afterEach(() => {
  cleanup();
  resetI18n();
  setActiveRoomsApi({ list: () => Promise.resolve({ ok: false, reason: 'error' }) });
  window.history.replaceState(null, '', '/');
  syncLocation();
});

describe('filterRooms', () => {
  const rooms = [{ id: 'Alpha-1', peers: 2 }, { id: 'beta', peers: 1 }];
  it('is a case-insensitive substring of the id; empty keeps all', () => {
    expect(filterRooms(rooms, 'ALPH').map((r) => r.id)).toEqual(['Alpha-1']);
    expect(filterRooms(rooms, ' ').length).toBe(2);
    expect(filterRooms(rooms, 'zzz')).toEqual([]);
  });
});

describe('/activeRooms', () => {
  it('is routed (not the "pending" page), with a focused heading', async () => {
    stub(ok([]));
    syncLocation();
    render(<Router />);
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: 'Active rooms' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('lists the rooms with their people and a join link to /join/<id> of this origin (the server URL is not used)', async () => {
    const list = stub(ok([{ id: 'alpha', peers: 3 }, { id: 'beta', peers: 1 }]));
    render(<ActiveRooms />);
    expect(screen.getByRole('status').textContent).toContain('Loading rooms');
    await settle();
    expect(list).toHaveBeenCalledTimes(1);
    const rows = within(screen.getByRole('list', { name: 'Active rooms' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('alpha');
    expect(rows[0]?.textContent).toContain('3 in the room');
    expect(screen.getByRole('link', { name: 'Join room alpha' }).getAttribute('href')).toBe('/join/alpha');
    expect(screen.getByText('2 of 2 rooms')).toBeTruthy();
  });

  it('search narrows the list as you type, says when nothing matches, and the field is a labelled search', async () => {
    stub(ok([{ id: 'alpha', peers: 3 }, { id: 'beta', peers: 1 }, { id: 'alphabet', peers: 2 }]));
    render(<ActiveRooms />);
    await settle();
    const box = screen.getByRole('searchbox', { name: 'Search rooms' });
    expect(screen.getByRole('search')).toBeTruthy();
    await userEvent.type(box, 'alph');
    expect(screen.getAllByRole('listitem').map((e) => e.textContent)).toEqual([expect.stringContaining('alpha'), expect.stringContaining('alphabet')]);
    expect(screen.getByText('2 of 3 rooms')).toBeTruthy();
    await userEvent.type(box, 'zzz');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('No room matches your search.')).toBeTruthy();
  });

  it('an empty server list says so', async () => {
    stub(ok([]));
    render(<ActiveRooms />);
    await settle();
    expect(screen.getByText('No active rooms right now.')).toBeTruthy();
  });

  it('Refresh asks again once per click; no polling', async () => {
    vi.useFakeTimers();
    try {
      const list = stub(ok([{ id: 'a', peers: 1 }]), ok([{ id: 'a', peers: 1 }, { id: 'b', peers: 4 }]));
      render(<ActiveRooms />);
      await settle();
      act(() => { vi.advanceTimersByTime(10 * 60_000); });
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => { screen.getByRole('button', { name: 'Refresh' }).click(); await Promise.resolve(); });
      expect(list).toHaveBeenCalledTimes(2);
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('"Load more" appends the next page (offset = rooms already shown) and de-duplicates', async () => {
    const list = stub(ok([{ id: 'a', peers: 5 }, { id: 'b', peers: 4 }], 3), ok([{ id: 'b', peers: 4 }, { id: 'c', peers: 1 }], 3));
    render(<ActiveRooms />);
    await settle();
    expect(screen.getByText('2 of 3 rooms')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(list.mock.calls[1]?.[0]?.offset).toBe(2);
    expect(screen.getAllByRole('listitem').map((e) => e.textContent.slice(0, 1))).toEqual(['a', 'b', 'c']);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('the next page starts after every entry received, including those dropped as invalid', async () => {
    const list = stub(ok([{ id: 'a', peers: 5 }, { id: 'b', peers: 4 }], 5, 3), ok([{ id: 'c', peers: 1 }], 5, 2));
    render(<ActiveRooms />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(list.mock.calls[1]?.[0]?.offset).toBe(3); // 3 received, only 2 shown
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull(); // 3 + 2 = 5 = total
  });

  it('a failed "Load more" keeps the list and shows the error next to it; asking again works', async () => {
    const list = stub(ok([{ id: 'a', peers: 5 }], 2), { ok: false, reason: 'error' }, ok([{ id: 'b', peers: 1 }], 2));
    render(<ActiveRooms />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(screen.getByRole('alert').textContent).toBe('The list of active rooms could not be loaded.');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('searchbox', { name: 'Search rooms' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(list.mock.calls[2]?.[0]?.offset).toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('a failed Refresh keeps the list too', async () => {
    stub(ok([{ id: 'a', peers: 5 }]), { ok: false, reason: 'rate_limited' });
    render(<ActiveRooms />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByRole('alert').textContent).toBe('Too many requests. Try again in a moment.');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('an empty page ends the list: no button that asks for the same nothing again', async () => {
    stub(ok([{ id: 'a', peers: 5 }], 9), ok([], 9, 0));
    render(<ActiveRooms />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('the page is switched off: it explains it, with no list and no retry button', async () => {
    stub({ ok: false, reason: 'disabled' });
    render(<ActiveRooms />);
    await settle();
    expect(screen.getByText(/switched off on this server/)).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('a sign-in is required: it points to the login page', async () => {
    stub({ ok: false, reason: 'auth' });
    render(<ActiveRooms />);
    await settle();
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
  });

  it('a failure shows an alert and a retry that asks once more (429 gets its own text)', async () => {
    const list = stub({ ok: false, reason: 'rate_limited', retryAfterSec: 5 }, ok([{ id: 'a', peers: 1 }]));
    render(<ActiveRooms />);
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('Too many requests. Try again in a moment.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('leaving the page aborts the request in flight and shows nothing afterwards', async () => {
    let signal: AbortSignal | undefined;
    let resolve: (r: ActiveRoomsResult) => void = () => undefined;
    setActiveRoomsApi({
      list: (o) => {
        signal = o?.signal;
        return new Promise((r) => { resolve = r; });
      },
    });
    const { unmount } = render(<ActiveRooms />);
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { resolve(ok([{ id: 'late', peers: 1 }])); await Promise.resolve(); });
    expect(document.body.textContent).not.toContain('late');
  });

  it('room ids are rendered as text', async () => {
    stub(ok([{ id: 'a.b_c-1', peers: 1 }]));
    render(<ActiveRooms />);
    await settle();
    expect(document.querySelector('.ae-rooms__id')?.textContent).toBe('a.b_c-1');
  });
});
