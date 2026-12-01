// P5-T27: the /widget page (iframe view and popup of the support widget).
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { resetI18n } from '../../i18n';
import { matchRoute } from '../navigation';
import { Router } from '../router';
import { WidgetView } from './WidgetView';

let brand: unknown;
let active: unknown;
let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function at(search: string): void {
  window.history.replaceState(null, '', `/widget${search}`);
}

async function settleAll(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  brand = { message: { widget: { room_id: 'support', title: 'Help desk', subtitle: 'We answer in a minute' } } };
  active = { message: true };
  fetchMock = vi.fn((url: string) => Promise.resolve(url === '/brand' ? json(brand) : json(active)));
  vi.stubGlobal('fetch', fetchMock);
  at('');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetI18n();
  window.history.replaceState(null, '', '/');
});

describe('/widget', () => {
  it('is a real route, not the "pending" page', async () => {
    expect(matchRoute('/widget')).toEqual({ name: 'widget' });
    render(<Router />);
    await settleAll();
    expect(screen.getByRole('heading', { level: 1, name: 'Help desk' })).toBeTruthy();
  });

  it('shows the operator\'s title and text, the name field and the join button', async () => {
    render(<WidgetView />);
    expect(screen.getByRole('status').textContent).toContain('Loading');
    await settleAll();
    expect(screen.getByRole('heading', { level: 1, name: 'Help desk' })).toBeTruthy();
    expect(screen.getByText('We answer in a minute')).toBeTruthy();
    expect(screen.getByLabelText('Your name')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join the call' })).toBeTruthy();
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('operator text is text: markup in a title or a subtitle is shown, never parsed', async () => {
    brand = { message: { widget: { room_id: 'support', title: '<img src=x onerror=alert(1)>', subtitle: '<b>bold</b>' } } };
    render(<WidgetView />);
    await settleAll();
    expect(document.querySelector('main img')).toBeNull();
    expect(document.querySelector('main b')).toBeNull();
    expect(screen.getByText('<b>bold</b>')).toBeTruthy();
  });

  it('says whether somebody is online (the poll of the widget) with the operator\'s words, and stops when the page goes', async () => {
    brand = { message: { widget: { room_id: 'support', online_text: 'We are here' } } };
    const view = render(<WidgetView />);
    await settleAll();
    const status = document.querySelector('.ae-widget__status');
    expect(status?.textContent).toBe('We are here');
    expect(status?.getAttribute('data-status')).toBe('online');
    const calls = fetchMock.mock.calls.filter((c) => c[0] === '/isWidgetRoomActive');
    expect(calls).toHaveLength(1);
    expect(JSON.parse((calls[0]?.[1] as RequestInit).body as string)).toEqual({ roomId: 'support' });
    active = { message: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(document.querySelector('.ae-widget__status')?.textContent).toBe('Offline');
    view.unmount();
    const before = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock.mock.calls.length).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a room named in the address that is not the widget room has no status request and no status text', async () => {
    at('?room=someone-else');
    render(<WidgetView />);
    await settleAll();
    expect(screen.getByRole('button', { name: 'Join the call' })).toBeTruthy();
    expect(fetchMock.mock.calls.filter((c) => c[0] === '/isWidgetRoomActive')).toHaveLength(0);
    expect(document.querySelector('.ae-widget__status')?.textContent).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a status that cannot be read shows no status text at all', async () => {
    active = 'not json';
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === '/brand' ? json(brand) : new Response('<html>', { status: 502 })));
    render(<WidgetView />);
    await settleAll();
    expect(document.querySelector('.ae-widget__status')?.textContent).toBe('');
  });

  it('draws the experts (https images only) with their names', async () => {
    brand = { message: { widget: { room_id: 'support', expert_images: 'https://a.example/1.png,http://a.example/2.png', expert_names: 'Ada' } } };
    render(<WidgetView />);
    await settleAll();
    const imgs = document.querySelectorAll('img.ae-widget__expert');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('alt')).toBe('Ada');
    expect(imgs[0]?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('the name leads to the join flow of the support room; the popup flag and the join options of the address go along', async () => {
    vi.useRealTimers();
    at('?aedes_widget=1&audio=false');
    const user = userEvent.setup();
    render(<WidgetView />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.querySelector('.ae-widget--popup')).not.toBeNull();
    await user.type(screen.getByLabelText('Your name'), 'Ada Lovelace');
    await user.click(screen.getByRole('button', { name: 'Join the call' }));
    expect(window.location.pathname).toBe('/join/support');
    expect(new URLSearchParams(window.location.search).get('name')).toBe('Ada Lovelace');
    expect(new URLSearchParams(window.location.search).get('aedes_widget')).toBe('1');
    expect(new URLSearchParams(window.location.search).get('audio')).toBe('false');
  });

  it('submitting with the keyboard works (Enter in the name field)', async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    render(<WidgetView />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await user.type(screen.getByLabelText('Your name'), 'Bo{Enter}');
    expect(window.location.pathname).toBe('/join/support');
  });

  it.each([
    ['no support room configured', { message: { widget: {} } }],
    ['a widget disabled in the brand', { message: { widget: { enabled: 'false', room_id: 'support' } } }],
    ['no brand at all', { message: false }],
  ])('%s: says so, offers the way back, makes no status request', async (_label, body) => {
    brand = body;
    render(<WidgetView />);
    await settleAll();
    expect(screen.getByText('Live support is not available on this server.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to start' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join the call' })).toBeNull();
    expect(fetchMock.mock.calls.filter((c) => c[0] === '/isWidgetRoomActive')).toHaveLength(0);
  });

  it('an unreachable /brand is the same as no brand', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new TypeError('offline')));
    render(<WidgetView />);
    await settleAll();
    expect(screen.getByText('Live support is not available on this server.')).toBeTruthy();
  });

  it('leaving the page before /brand answers does not update an unmounted tree', async () => {
    const view = render(<WidgetView />);
    view.unmount();
    await settleAll();
    expect(vi.getTimerCount()).toBe(0);
  });
});
