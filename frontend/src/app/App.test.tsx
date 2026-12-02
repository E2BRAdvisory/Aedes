/* eslint-disable @typescript-eslint/unbound-method -- the mocks are asserted by reference */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { roomStore } from '../store/roomStore';
import { App } from './App';
import { clearJoinToken } from './joinToken';
import { navigate, syncLocation } from './navigation';
import type { LoginResult, PagesApi, RoomActivity, RoomCheck } from './pagesApi';
import { nextDelayMs, WAITING_POLL_MS, WAITING_REDIRECT_MS, WAITING_REQUEST_TIMEOUT_MS } from './routes/WaitingRoom';
import { clavisService, setPagesApi, setRoomSession, type RoomSession } from './services';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = 'B'.repeat(42) + 'A';

interface FakeApi extends PagesApi {
  isRoomActive: ReturnType<typeof vi.fn<PagesApi['isRoomActive']>>;
  login: ReturnType<typeof vi.fn<PagesApi['login']>>;
}

function fakeApi(activity: RoomActivity | RoomActivity[] = 'active', login?: LoginResult): FakeApi {
  const queue = Array.isArray(activity) ? [...activity] : null;
  return {
    isRoomActive: vi.fn<PagesApi['isRoomActive']>(() => Promise.resolve<RoomCheck>({ state: queue === null ? (activity as RoomActivity) : (queue.length > 1 ? queue.shift() : queue[0]) ?? 'unknown' })),
    login: vi.fn<PagesApi['login']>(() => Promise.resolve(login ?? { ok: true, token: 'tok.en', displayName: 'Host', allowedRooms: ['*'] })),
  };
}

function supportWebRTC(on = true): void {
  vi.stubGlobal('RTCPeerConnection', on ? function FakePeerConnection() {} : undefined);
  Object.defineProperty(navigator, 'mediaDevices', { value: on ? { getUserMedia: vi.fn() } : undefined, configurable: true });
  vi.stubGlobal('isSecureContext', on);
  Object.defineProperty(window, 'isSecureContext', { value: on, configurable: true });
}

async function renderAt(url: string, state: unknown = null) {
  window.history.replaceState(state, '', url);
  syncLocation();
  const view = render(<App />);
  await act(async () => {
    await Promise.resolve();
  });
  if (url.startsWith('/maker')) await screen.findByRole('heading', { level: 1 }); // the maker page is a lazy chunk (P5-T28)
  return view;
}

/** Page-level alerts only: the shell also mounts empty live regions with role=alert. */
const alerts = () => screen.queryAllByRole('alert').filter((el) => el.textContent !== '');

const heading = () => screen.getByRole('heading', { level: 1 }).textContent;

describe('App routing', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    supportWebRTC(true);
    fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ message: false }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearJoinToken();
    setRoomSession(null);
    roomStore.getState().resetRoom();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    window.history.replaceState(null, '', '/');
  });

  it.each([
    ['/', 'Aedes'],
    ['/newcall', 'New call'],
    ['/login', 'Sign in'],
    ['/privacy', 'Privacy'],
    ['/about', 'About'],
    ['/maker', 'Embed maker'],
  ])('%s renders its page inside a main landmark with a focused heading', async (url, title) => {
    setPagesApi(fakeApi());
    await renderAt(url);
    expect(heading()).toBe(title);
    expect(screen.getByRole('main')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
    expect(document.title).toContain(title === 'Aedes' ? 'Aedes' : title);
  });

  it('offers a skip link to the main landmark', async () => {
    await renderAt('/');
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(skip.getAttribute('href')).toBe('#main');
    expect(document.getElementById('main')).not.toBeNull();
  });

  it.each(['/nope', '/join/login', '/join/a%2Fb', '/join/a..b', '/join/%00', '/join/' + 'a'.repeat(65)])(
    'renders NotFound for %s',
    async (url) => {
      await renderAt(url);
      expect(heading()).toBe('Page not found');
      expect(screen.getByRole('link', { name: 'Back to start' }).getAttribute('href')).toBe('/');
    },
  );

  it('Landing joins a typed room and refuses a hostile name', async () => {
    setPagesApi(fakeApi());
    await renderAt('/');
    const input = screen.getByLabelText('Room name');
    fireEvent.change(input, { target: { value: '../etc' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(alerts()[0]?.textContent).toContain('Use letters');
    expect(window.location.pathname).toBe('/');
    fireEvent.change(input, { target: { value: 'my-room' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(window.location.pathname).toBe('/join/my-room');
  });

  it('Landing links to the most recent room', async () => {
    window.localStorage.setItem('aedes:recent-room', 'old-room');
    await renderAt('/');
    expect(screen.getByRole('link', { name: 'old-room' }).getAttribute('href')).toBe('/join/old-room');
  });

  it('renders the unsupported-browser page when WebRTC is missing', async () => {
    supportWebRTC(false);
    await renderAt('/join/demo');
    expect(heading()).toBe('This browser cannot join calls');
    expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(3);
  });

  it('/join without a room goes back to the landing page', async () => {
    await renderAt('/join');
    expect(window.location.pathname).toBe('/');
    expect(heading()).toBe('Aedes');
  });

  it('/join?room=<invalid> shows an error and not the room', async () => {
    await renderAt('/join?room=login');
    expect(heading()).toBe('Invalid room link');
    expect(alerts().length).toBeGreaterThan(0);
  });
});

describe('Join flow', () => {
  beforeEach(() => {
    supportWebRTC(true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearJoinToken();
    setRoomSession(null);
    roomStore.getState().resetRoom();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    window.history.replaceState(null, '', '/');
  });

  it('removes the token from the address bar keeping the query, takes #clavis into the key service, and keeps the token for the tab', async () => {
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt(`/join?room=demo&token=aa.bb.cc&name=Al#clavis=${KEY}`);
    expect(window.location.search).toBe('?room=demo&name=Al');
    expect(window.location.hash).toBe(''); // the fragment went to the key service at once
    await act(async () => {
      await clavisService.ready();
    });
    expect(clavisService.shareFragment()).toBe(`#clavis=${KEY}`);
    expect(JSON.stringify(Object.entries(window.sessionStorage))).not.toContain('aa.bb.cc'); // the token is never stored
    // a token holder skips the activity check and lands on the prejoin form
    expect(api.isRoomActive).not.toHaveBeenCalled();
    expect(heading()).toBe('Join the room');
    expect(screen.getByLabelText<HTMLInputElement>('Your name').value).toBe('Al');
  });

  it('sends an unknown room to the waiting room, polls every 5 s and joins 800 ms after it opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const api = fakeApi(['inactive', 'inactive', 'inactive', 'active']);
    setPagesApi(api);
    await renderAt('/join/demo-room');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(heading()).toBe('Waiting for the room');
    expect(api.isRoomActive).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS);
    });
    expect(api.isRoomActive).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS);
    });
    expect(screen.getByText(/The room is open/)).toBeTruthy();
    expect(heading()).toBe('Waiting for the room');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_REDIRECT_MS);
    });
    expect(heading()).toBe('Join the room');
    const calls = api.isRoomActive.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS * 3);
    });
    expect(api.isRoomActive.mock.calls.length).toBe(calls); // polling stopped
  });

  it('does not poll while the tab is hidden and checks again when it becomes visible', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join/demo-room');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    const before = api.isRoomActive.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS * 3);
    });
    expect(api.isRoomActive.mock.calls.length).toBe(before);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.isRoomActive.mock.calls.length).toBe(before + 1);
  });

  it('stops polling when the waiting room unmounts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const api = fakeApi('inactive');
    setPagesApi(api);
    const view = await renderAt('/join/demo-room');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    view.unmount();
    const before = api.isRoomActive.mock.calls.length;
    await vi.advanceTimersByTimeAsync(WAITING_POLL_MS * 4);
    expect(api.isRoomActive.mock.calls.length).toBe(before);
  });

  it('goes straight to the prejoin form when the endpoint cannot tell (open deployment)', async () => {
    setPagesApi(fakeApi('unknown'));
    await renderAt('/join/demo-room');
    expect(heading()).toBe('Join the room');
  });

  it('the room creator skips the waiting room (history state from /newcall)', async () => {
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join/demo-room', { aedesSkipWait: true });
    expect(heading()).toBe('Join the room');
    expect(api.isRoomActive).not.toHaveBeenCalled();
  });

  it('joining mounts the four zones, starts the session, and unmounting releases it', async () => {
    const session: RoomSession = { start: vi.fn(), leave: vi.fn(), release: vi.fn() };
    setRoomSession(session);
    setPagesApi(fakeApi('active'));
    const view = await renderAt(`/join?room=demo&name=Al#clavis=${KEY}`);
    fireEvent.submit(screen.getByLabelText('Your name').closest('form') as HTMLFormElement);
    expect(session.start).toHaveBeenCalledWith(expect.objectContaining({ roomId: 'demo', name: 'Al' }));
    expect(vi.mocked(session.start).mock.calls[0]?.[0]).not.toHaveProperty('clavis'); // the key reaches the session through clavisService
    expect(screen.getByRole('banner')).toBeTruthy(); // Limen
    expect(screen.getByRole('main', { name: 'Participants' })).toBeTruthy(); // Spatium
    expect(screen.getByRole('toolbar', { name: 'Call controls' })).toBeTruthy(); // Instrumenta
    expect(document.querySelector('.ae-room__tabularium .ae-tabularium')).not.toBeNull(); // Tabularium (P4-T19: the real drawer)
    expect(window.localStorage.getItem('aedes:recent-room')).toBe('demo');
    expect(window.localStorage.length).toBe(1); // clavis is never persisted in localStorage
    view.unmount();
    expect(session.release).toHaveBeenCalled(); // the deferred exit (a StrictMode remount cancels it); `leave` is the user's exit
  });

  it('requires a display name before joining', async () => {
    const session: RoomSession = { start: vi.fn(), leave: vi.fn() };
    setRoomSession(session);
    setPagesApi(fakeApi('active'));
    await renderAt('/join/demo');
    fireEvent.submit(screen.getByLabelText('Your name').closest('form') as HTMLFormElement);
    expect(alerts()[0]?.textContent).toContain('Enter the name');
    expect(session.start).not.toHaveBeenCalled();
  });
});

describe('NewCall and #clavis', () => {
  beforeEach(() => {
    supportWebRTC(true);
    window.sessionStorage.clear();
    clavisService.reset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    clavisService.reset({ forget: true });
    window.history.replaceState(null, '', '/');
  });

  it('starts a call with a generated slug and no key by default', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{"message":false}')));
    vi.stubGlobal('fetch', fetchMock);
    setPagesApi(fakeApi('inactive'));
    await renderAt('/newcall');
    const slug = screen.getByLabelText<HTMLInputElement>('Room name').value;
    expect(slug).toMatch(/^ae-[a-z2-9]{4}-[a-z2-9]{4}$/);
    fireEvent.click(screen.getByRole('button', { name: 'Start call' }));
    expect(window.location.pathname).toBe(`/join/${slug}`);
    expect(window.location.hash).toBe('');
  });

  it('puts the key only in the fragment: never in a request, the query or the pathname', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{"message":false}')));
    vi.stubGlobal('fetch', fetchMock);
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/newcall');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Start call' }));
    // the key is handed to the service before navigating: the URL (and so any history entry) never holds it
    expect(window.location.hash).toBe('');
    await act(async () => {
      await clavisService.ready();
    });
    const key = clavisService.shareFragment().slice('#clavis='.length);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(window.location.search).not.toContain(key);
    expect(window.location.pathname).not.toContain(key);
    await act(async () => {
      await Promise.resolve();
    });
    // the creator lands on the prejoin form without any activity request, and no request mentions the key
    expect(api.isRoomActive).not.toHaveBeenCalled();
    const everything = JSON.stringify([fetchMock.mock.calls, api.isRoomActive.mock.calls, api.login.mock.calls]);
    expect(everything).not.toContain(key);
    expect(document.referrer).not.toContain(key);
  });

  it('does not log the key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    setPagesApi(fakeApi('inactive'));
    await renderAt('/newcall');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Start call' }));
    await act(async () => {
      await clavisService.ready();
    });
    const key = clavisService.shareFragment().slice('#clavis='.length);
    expect(key).toHaveLength(43);
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(key);
  });

  it('refuses an invalid typed slug', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    await renderAt('/newcall');
    fireEvent.change(screen.getByLabelText('Room name'), { target: { value: 'a..b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start call' }));
    expect(window.location.pathname).toBe('/newcall');
    expect(alerts().length).toBeGreaterThan(0);
  });
});

describe('Login', () => {
  beforeEach(() => {
    supportWebRTC(true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    window.sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearJoinToken();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  const fill = (user: string, pass: string) => {
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: user } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: pass } });
    fireEvent.submit(screen.getByLabelText('Username').closest('form') as HTMLFormElement);
  };

  it('posts the credentials, remembers the token and continues to the new-call page', async () => {
    const api = fakeApi();
    setPagesApi(api);
    await renderAt('/login');
    fill('alice', 's3cret');
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.login).toHaveBeenCalledWith('alice', 's3cret');
    expect(window.sessionStorage.getItem('aedes:peer-token')).toBeNull();
    expect(window.location.pathname).toBe('/newcall');
  });

  it('auto-joins the room that sent the user to login', async () => {
    setPagesApi(fakeApi());
    window.sessionStorage.setItem('aedes:autojoin', 'demo-room');
    await renderAt('/login');
    fill('alice', 'pw');
    await act(async () => {
      await Promise.resolve();
    });
    expect(window.location.pathname).toBe('/join/demo-room');
    expect(window.sessionStorage.getItem('aedes:autojoin')).toBeNull();
  });

  it('never navigates to a hostile auto-join value', async () => {
    setPagesApi(fakeApi());
    window.sessionStorage.setItem('aedes:autojoin', 'https://evil.test/');
    await renderAt('/login');
    fill('alice', 'pw');
    await act(async () => {
      await Promise.resolve();
    });
    expect(window.location.pathname).toBe('/newcall');
  });

  it('shows the failure, clears the password and does not navigate', async () => {
    const api = fakeApi('active', { ok: false, code: 'auth.invalid_credentials', status: 401 });
    setPagesApi(api);
    await renderAt('/login');
    fill('alice', 'wrong');
    await act(async () => {
      await Promise.resolve();
    });
    expect(alerts().length).toBeGreaterThan(0);
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
    expect(window.location.pathname).toBe('/login');
  });

  it('asks for both fields before posting', async () => {
    const api = fakeApi();
    setPagesApi(api);
    await renderAt('/login');
    fill('', '');
    expect(api.login).not.toHaveBeenCalled();
    expect(alerts().length).toBeGreaterThan(0);
  });

  it('navigate() from the waiting-room link keeps working with the SPA history', async () => {
    setPagesApi(fakeApi('inactive'));
    await renderAt('/join/demo-room');
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('link', { name: 'Sign in as host' }));
    expect(window.location.pathname).toBe('/login');
    expect(window.sessionStorage.getItem('aedes:autojoin')).toBe('demo-room');
    act(() => {
      navigate('/');
    });
  });
});

describe('review fixes', () => {
  beforeEach(() => {
    supportWebRTC(true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearJoinToken();
    setRoomSession(null);
    roomStore.getState().resetRoom();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    window.history.replaceState(null, '', '/');
  });

  const submitName = (name = 'Al') => {
    const input = screen.getByLabelText('Your name');
    fireEvent.change(input, { target: { value: name } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
  };

  it('binds the token to its room: leaving and entering another room does not reuse it', async () => {
    const session: RoomSession = { start: vi.fn(), leave: vi.fn() };
    setRoomSession(session);
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join?room=a&token=t.k');
    submitName();
    expect(session.start).toHaveBeenLastCalledWith(expect.objectContaining({ roomId: 'a', token: 't.k' }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave room' }));
    expect(session.leave).toHaveBeenCalled();
    act(() => {
      navigate('/join/b');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.isRoomActive).toHaveBeenCalledWith('b', expect.anything()); // not skipped: token was dropped
    expect(heading()).toBe('Waiting for the room');
  });

  it('passes no token to start for a room it was not issued for', async () => {
    const session: RoomSession = { start: vi.fn(), leave: vi.fn() };
    setRoomSession(session);
    setPagesApi(fakeApi('active'));
    await renderAt('/join?room=a&token=t.k');
    submitName();
    clearJoinToken();
    cleanup();
    await renderAt('/join/b');
    submitName();
    const last = vi.mocked(session.start).mock.calls.at(-1)?.[0];
    expect(last?.roomId).toBe('b');
    expect(last?.token).toBeUndefined();
  });

  it('a reload after the strip has no token', async () => {
    setPagesApi(fakeApi('inactive'));
    await renderAt('/join?room=a&token=t.k');
    expect(window.location.search).toBe('?room=a');
    cleanup();
    clearJoinToken(); // a reload resets module memory
    await renderAt(window.location.pathname + window.location.search);
    await act(async () => {
      await Promise.resolve();
    });
    expect(heading()).toBe('Waiting for the room');
  });

  it('removes a token that fails validation from the address bar too', async () => {
    setPagesApi(fakeApi('unknown'));
    await renderAt('/join?room=demo&token=bad%20tok%3Cx');
    expect(window.location.search).toBe('?room=demo');
  });

  it('the skip link moves focus and the address bar holds no fragment', async () => {
    setPagesApi(fakeApi('unknown'));
    await renderAt(`/join/demo#clavis=${KEY}`);
    fireEvent.click(screen.getByRole('link', { name: 'Skip to content' }));
    expect(window.location.hash).toBe('');
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('no internal anchor of the pages targets a fragment other than the skip link', async () => {
    setPagesApi(fakeApi('unknown'));
    await renderAt(`/join/demo#clavis=${KEY}`);
    const hashLinks = [...document.querySelectorAll('a[href^="#"]')].map((a) => a.getAttribute('href'));
    expect(hashLinks).toEqual(['#main']);
  });

  it('translates the connection state in the Limen', async () => {
    setRoomSession({ start: vi.fn(), leave: vi.fn() });
    setPagesApi(fakeApi('unknown'));
    await renderAt('/join/demo');
    submitName();
    act(() => {
      roomStore.setState({ connection: 'resuming' });
    });
    expect(screen.getByRole('banner').textContent).toContain('Reconnecting');
  });
});

describe('WaitingRoom polling resilience', () => {
  beforeEach(() => {
    supportWebRTC(true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    window.history.replaceState(null, '', '/');
  });

  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it('nextDelayMs backs off exponentially, caps, and honours Retry-After', () => {
    expect([0, 1, 2, 3, 5].map((n) => nextDelayMs(n))).toEqual([5000, 10_000, 20_000, 40_000, 60_000]);
    expect(nextDelayMs(1, 30)).toBe(30_000);
    expect(nextDelayMs(1, 1)).toBe(10_000);
    expect(nextDelayMs(1, 600)).toBe(60_000);
  });

  it('times out each poll, then waits 10 s after the first failure', async () => {
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join/demo');
    await tick(0);
    expect(heading()).toBe('Waiting for the room');
    api.isRoomActive.mockImplementation((_id, signal) =>
      new Promise<RoomCheck>((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve({ state: 'unknown' });
        });
      }),
    );
    await tick(WAITING_POLL_MS); // poll #2 starts and hangs
    expect(api.isRoomActive).toHaveBeenCalledTimes(2);
    await tick(WAITING_REQUEST_TIMEOUT_MS); // timeout -> failure 1 -> next in 10 s
    await tick(9999);
    expect(api.isRoomActive).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(api.isRoomActive).toHaveBeenCalledTimes(3);
  });

  it('honours Retry-After on 429-like answers', async () => {
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join/demo');
    await tick(0);
    api.isRoomActive.mockResolvedValue({ state: 'unknown', retryAfterSec: 30 });
    await tick(WAITING_POLL_MS);
    expect(api.isRoomActive).toHaveBeenCalledTimes(2);
    await tick(29_999);
    expect(api.isRoomActive).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(api.isRoomActive).toHaveBeenCalledTimes(3);
  });

  it('never has two requests in flight and ignores the result of an aborted one', async () => {
    const api = fakeApi('inactive');
    setPagesApi(api);
    await renderAt('/join/demo');
    await tick(0);
    const resolvers: ((r: RoomCheck) => void)[] = [];
    api.isRoomActive.mockImplementation(
      () =>
        new Promise<RoomCheck>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    await tick(WAITING_POLL_MS); // request #2 in flight
    expect(resolvers).toHaveLength(1);
    await tick(1000);
    expect(resolvers).toHaveLength(1); // no second request while the first is pending
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange')); // aborts #2, starts #3
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(2);
    await act(async () => {
      resolvers[0]?.({ state: 'active' }); // late result of the aborted request
      await Promise.resolve();
    });
    expect(screen.queryByText(/The room is open/)).toBeNull();
    await act(async () => {
      resolvers[1]?.({ state: 'inactive' });
      await Promise.resolve();
    });
    await tick(WAITING_POLL_MS);
    expect(resolvers).toHaveLength(3); // exactly one reschedule
  });
});
