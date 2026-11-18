/** `#clavis` across the real flow: NewCall -> Join -> Prejoin -> login -> back, and a SignalingClient that really sends. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../core/events/EventBus';
import { SignalingClient } from '../core/signaling/SignalingClient';
import { FakeBroadcastHub, FakePageEnv, FakeStorage, MockSignalingBus, roomJoinedPayload } from '../core/signaling/testing/MockSignalingBus';
import { roomStore } from '../store/roomStore';
import { App } from './App';
import { clearJoinToken } from './joinToken';
import { navigate, syncLocation } from './navigation';
import type { PagesApi, RoomCheck } from './pagesApi';
import { clavisService, redirectToLogin, setPagesApi } from './services';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SUBJECT_KEY = 'B'.repeat(42) + 'A';
const std = (k: string): string => k.replaceAll('-', '+').replaceAll('_', '/');
const hexOf = (k: string): string => {
  const bin = atob(std(k) + '=');
  return Array.from(bin, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
};
const mentionsKey = (value: unknown, key: string): boolean => {
  const text = JSON.stringify(value);
  return text.includes(key) || text.includes(std(key)) || text.includes(hexOf(key));
};

function supportWebRTC(): void {
  vi.stubGlobal('RTCPeerConnection', function FakePeerConnection() {});
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
}

async function renderAt(url: string) {
  window.history.replaceState(null, '', url);
  syncLocation();
  const view = render(<App />);
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

const api = (): PagesApi => ({
  isRoomActive: vi.fn(() => Promise.resolve<RoomCheck>({ state: 'active' })),
  login: vi.fn(() => Promise.resolve({ ok: true as const, token: 'tok.en', displayName: 'Host', allowedRooms: ['*'] })),
});

beforeEach(() => {
  supportWebRTC();
  window.sessionStorage.clear();
  window.localStorage.clear();
  clavisService.reset({ forget: true });
});
afterEach(() => {
  cleanup();
  clearJoinToken();
  clavisService.reset({ forget: true });
  roomStore.getState().resetRoom();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('#clavis through the whole join flow', () => {
  it('NewCall -> Join -> Prejoin -> denied -> login -> back: the key is kept, never in the URL, a history entry or a request', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{"message":false}')));
    vi.stubGlobal('fetch', fetchMock);
    setPagesApi(api());
    const pushes = vi.spyOn(window.history, 'pushState');
    const replaces = vi.spyOn(window.history, 'replaceState');
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));

    await renderAt('/newcall');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Start call' }));
    await act(async () => {
      await clavisService.ready();
    });
    const slug = window.location.pathname.replace('/join/', '');
    const key = clavisService.shareFragment().slice('#clavis='.length);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(key);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Join the room'); // Prejoin

    // room.denied{unauthorized} -> login page (an in-app route) ...
    act(() => {
      redirectToLogin('/login', slug);
    });
    expect(window.location.pathname).toBe('/login');
    // ... and back to the room without a fragment
    act(() => {
      navigate(`/join/${slug}`);
    });
    expect(clavisService.shareFragment()).toBe(`#clavis=${key}`);
    expect(window.location.hash).toBe('');
    // a full reload of the page in between: the module state is gone, sessionStorage keeps the key
    clavisService.reset();
    cleanup();
    await renderAt(`/join/${slug}`);
    await act(async () => {
      await clavisService.ready();
    });
    expect(clavisService.shareFragment()).toBe(`#clavis=${key}`);
    expect(window.localStorage.length).toBeLessThanOrEqual(1); // recent-room only
    expect(window.localStorage.getItem('aedes:recent-room') === null || !mentionsKey([...Array(window.localStorage.length).keys()].map((i) => window.localStorage.getItem(window.localStorage.key(i) ?? '')), key)).toBe(true);

    expect(mentionsKey(pushes.mock.calls, key)).toBe(false);
    expect(mentionsKey(replaces.mock.calls, key)).toBe(false);
    expect(mentionsKey(fetchMock.mock.calls, key)).toBe(false);
    for (const c of consoles) expect(mentionsKey(c.mock.calls, key)).toBe(false);
    expect(mentionsKey(document.documentElement.outerHTML, key)).toBe(false);
  });

  it('cold start from a link with a fragment: removed at once, kept for the tab, requests clean', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{"message":false}')));
    vi.stubGlobal('fetch', fetchMock);
    setPagesApi(api());
    window.history.replaceState(null, '', `/join/demo#clavis=${SUBJECT_KEY}`); // the link as opened
    syncLocation();
    const replaces = vi.spyOn(window.history, 'replaceState');
    render(<App />);
    await act(async () => {
      await clavisService.ready();
    });
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem('aedes.clavis.demo')).toBe(SUBJECT_KEY);
    expect(clavisService.shareFragment()).toBe(`#clavis=${SUBJECT_KEY}`);
    expect(mentionsKey(fetchMock.mock.calls, SUBJECT_KEY)).toBe(false);
    expect(replaces.mock.calls.some((c) => mentionsKey(c[2], SUBJECT_KEY))).toBe(false);
  });

  it('a malformed fragment is removed and ignored, with the visible "not encrypted" state', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"message":false}'))));
    setPagesApi(api());
    await renderAt('/join/demo#clavis=short');
    expect(window.location.hash).toBe('');
    expect(clavisService.getSnapshot().status).toBe('invalid');
    expect(clavisService.relayCodec()).toBeUndefined();
  });
});

describe('a SignalingClient that really sends', () => {
  it('writes only sealed frames: no key (base64url, standard, hex) and no plaintext reach the socket or a request', async () => {
    window.history.replaceState(null, '', `/join/demo#clavis=${SUBJECT_KEY}`);
    await clavisService.capture('demo');
    const mock = new MockSignalingBus();
    const bus = createEventBus();
    const client = new SignalingClient({
      bus,
      client: { app: 'aedes-web', version: '0.0.0-test' },
      baseUrl: mock.baseUrl,
      ...mock.options(),
      storage: new FakeStorage(),
      pageEnv: new FakePageEnv(),
      createBroadcastChannel: new FakeBroadcastHub().factory,
      random: () => 0,
      logger: { debug: () => undefined, warn: () => undefined, error: () => undefined },
    });
    clavisService.installRelayCodec(client);
    expect(clavisService.getSnapshot().status).toBe('on');
    client.connect();
    await vi.waitFor(() => {
      expect(client.state).toBe('open');
    });
    mock.onFrame = (socket, frame) => {
      if (frame.type !== 'room.join') return false;
      mock.push(socket, 'room.joined', roomJoinedPayload('demo'), { ackOf: frame.id, roomId: 'demo' });
      return true;
    };
    const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };
    await client.request('room.join', { displayName: 'Ada', clientUuid: '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f', media, client: {} }, { roomId: 'demo' });
    const sent = client
      .request('chat.relay', { body: { msgId: '0190a5c2-7e00-7000-8000-0000000000a1', text: 'top secret words', kind: 'text', private: false }, recipients: [] }, { roomId: 'demo' })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(mock.socket.framesOf('chat.relay').length).toBe(1);
    });
    const frames = mock.socket.framesOf('chat.relay');
    expect(JSON.stringify(frames)).not.toContain('top secret words');
    expect((frames[0]?.payload['body'] as { enc?: string }).enc).toBe('A256GCM');
    expect(mentionsKey([mock.socket.frames, mock.mints], SUBJECT_KEY)).toBe(false);
    client.close();
    await sent;
  });

  it('a key that failed to derive refuses sealable frames instead of sending them in clear', async () => {
    vi.spyOn(crypto.subtle, 'deriveBits').mockRejectedValue(new Error('no crypto'));
    window.history.replaceState(null, '', `/join/demo#clavis=${SUBJECT_KEY}`);
    await clavisService.capture('demo');
    expect(clavisService.getSnapshot().status).toBe('error');
    const codec = clavisService.relayCodec();
    const chat = { id: '0190a5c2-7e00-7000-8000-0000000000a1', type: 'chat.relay', payload: { body: { msgId: 'x', text: 'secret', kind: 'text', private: false } }, timestamp: 1 };
    await expect(codec?.wrap?.(chat as never)).rejects.toThrow('not available');
    const vote = { id: chat.id, type: 'poll.vote', payload: { pollId: 'p', option: 1 }, timestamp: 1 };
    await expect(codec?.wrap?.(vote as never)).resolves.toBe(vote);
    await expect(codec?.unwrap?.({ ...chat, senderId: chat.id } as never)).resolves.toBeNull();
    const hook = clavisService.fpAuthFor('a', 'b');
    await expect(hook?.sign('v=0', 'offer')).rejects.toThrow();
    await expect(hook?.verify('v=0', 'offer', 'x')).resolves.toBe(false);
  });
});
