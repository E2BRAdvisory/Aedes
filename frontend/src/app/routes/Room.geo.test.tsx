// P5-T25: geolocation with consent mounted in the room page over the real runtime (tile menu, consent prompt, result cards, #clavis, lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClavisKey, parseClavisValue } from '../../core/crypto/clavis';
import { createSealingRelayCodec } from '../../core/signaling/codec';
import { OTHER_PEER, SELF_PEER, roomJoinedPayload, type MockSocket } from '../../core/signaling/testing/MockSignalingBus';
import { resetI18n } from '../../i18n';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { uiStore } from '../../store/uiStore';
import { TS, bootRig, otherPeer, settle, ROOM, type Rig } from '../roomTesting';
import { clavisService, getGeo, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const REQ = '0190a5c2-7e00-7000-8000-0000000000a1';
const FIX = { coords: { latitude: 45.5, longitude: 9.1, accuracy: 12, altitude: null }, timestamp: 1_700_000_000_000 };

let rig: Rig;
let stubs: { restore: () => void };

interface MountOptions {
  role?: 'guest' | 'presenter' | 'host';
  /** Role of the other participant (the asker, when it asks). */
  peerRole?: 'guest' | 'presenter' | 'host';
  geoFeature?: boolean;
}

async function mountRoom({ role = 'guest', peerRole = 'guest', geoFeature = true }: MountOptions = {}): Promise<Rig> {
  const r = bootRig([{ ...otherPeer(), role: peerRole }]);
  r.mock.welcomeOver = { features: { ...(r.mock.welcomeOver['features'] as Record<string, unknown>), geo: geoFeature } };
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') {
      const self = { peerId: SELF_PEER, displayName: 'Ada', role, media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false }, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false };
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [{ ...otherPeer(), role: peerRole }], self }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    if (frame.type.startsWith('geo.')) {
      r.mock.ack(socket, frame.id, true); // the hub accepts (its own rules are tested in Go)
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  await r.runtime.dispose();
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const sock = (): MockSocket => rig.mock.sockets[rig.mock.sockets.length - 1] as MockSocket;
const framesOf = (type: string) => rig.mock.sockets.flatMap((s) => s.framesOf(type));
const serverSends = async (type: string, payload: Record<string, unknown>, from = OTHER_PEER): Promise<void> => {
  await act(async () => {
    rig.mock.push(sock(), type, payload, { senderId: from, roomId: ROOM, targetPeerId: SELF_PEER });
    await settle(20);
  });
};
const toasts = (): string[] => uiStore.getState().toasts.map((x) => x.message);

function stubGeolocation(answer: 'fix' | 'denied' | 'timeout' | 'unavailable' | 'never'): ReturnType<typeof vi.fn> {
  const getCurrentPosition = vi.fn((ok: (f: typeof FIX) => void, ko: (e: { code: number }) => void) => {
    if (answer === 'fix') ok(FIX);
    else if (answer === 'denied') ko({ code: 1 });
    else if (answer === 'unavailable') ko({ code: 2 });
    else if (answer === 'timeout') ko({ code: 3 });
  });
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true });
  return getCurrentPosition;
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  uiStore.setState({ toasts: [] });
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  Reflect.deleteProperty(navigator, 'geolocation');
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

const camTile = (): HTMLElement => document.querySelector<HTMLElement>(`[data-tile-id="${OTHER_PEER}:cam"]`) as HTMLElement;
const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });

async function openTileMenu(u: ReturnType<typeof userEvent.setup>): Promise<void> {
  await u.click(within(camTile()).getByRole('button', { name: /^Actions for/ }));
}

describe('Room: geolocation, the presenter side', () => {
  it('a presenter asks from the camera tile menu: geo.request goes to that participant, a card waits, the entry is disabled meanwhile', async () => {
    await mountRoom({ role: 'presenter' });
    const u = user();
    await openTileMenu(u);
    await u.click(screen.getByRole('menuitem', { name: 'Request location' }));
    await act(async () => {
      await settle(20);
    });
    const sent = framesOf('geo.request');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.targetPeerId).toBe(OTHER_PEER);
    expect(sent[0]?.payload['requestId']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(screen.getByRole('article', { name: 'Location of Bo' })).toBeTruthy();
    expect(screen.getByText(/Waiting for .* to answer/)).toBeTruthy();
    await openTileMenu(u);
    expect(screen.getByRole('menuitem', { name: 'Location requested' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('the answer shows the coordinates and a link to OpenStreetMap that is only a link: no fetch, no window.open, new tab, noopener noreferrer', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('no network')));
    vi.stubGlobal('fetch', fetchSpy);
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    await mountRoom({ role: 'presenter' });
    const u = user();
    await openTileMenu(u);
    await u.click(screen.getByRole('menuitem', { name: 'Request location' }));
    await act(async () => {
      await settle(20);
    });
    const requestId = framesOf('geo.request')[0]?.payload['requestId'] as string;
    await serverSends('geo.grant', { requestId, position: { lat: 45.5, lon: 9.1, accuracy: 12, altitude: 120, timestamp: 1_700_000_000_000 } });
    const card = screen.getByRole('article', { name: 'Location of Bo' });
    expect(within(card).getByText('45.500000, 9.100000')).toBeTruthy();
    expect(within(card).getByText(/Accuracy about 12 m/)).toBeTruthy();
    const link = within(card).getByRole('link', { name: 'Open in OpenStreetMap' });
    expect(link.getAttribute('href')).toBe('https://www.openstreetmap.org/?mlat=45.500000&mlon=9.100000#map=16/45.500000/9.100000');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(open).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    // dismissing forgets the position
    await u.click(within(card).getByRole('button', { name: 'Dismiss' }));
    expect(document.body.textContent).not.toContain('45.500000');
  });

  it('a refusal tells the participant said no; a grant from anyone but the asked participant is ignored', async () => {
    await mountRoom({ role: 'presenter' });
    const u = user();
    await openTileMenu(u);
    await u.click(screen.getByRole('menuitem', { name: 'Request location' }));
    await act(async () => {
      await settle(20);
    });
    const requestId = framesOf('geo.request')[0]?.payload['requestId'] as string;
    await serverSends('geo.grant', { requestId, position: { lat: 1, lon: 1, accuracy: 1, timestamp: 1 } }, '0190a5c2-7e00-7000-8000-00000000f0ee');
    expect(screen.queryByText('1.000000, 1.000000')).toBeNull();
    await serverSends('geo.deny', { requestId, reason: 'denied' });
    expect(screen.getByText(/declined to share a location/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open in OpenStreetMap' })).toBeNull();
  });

  it('a guest has no entry, and nobody has it while the server has geolocation off', async () => {
    await mountRoom({ role: 'guest' });
    const u = user();
    await openTileMenu(u).catch(() => undefined);
    expect(screen.queryByRole('menuitem', { name: 'Request location' })).toBeNull();
    cleanup();
    await uninstallRoomRuntime();
    await mountRoom({ role: 'host', geoFeature: false });
    const menu = within(camTile()).queryByRole('button', { name: /^Actions for/ });
    if (menu !== null) await u.click(menu);
    expect(screen.queryByRole('menuitem', { name: 'Request location' })).toBeNull();
  });

  it('the entry is on the camera tile of ANOTHER participant only', async () => {
    await mountRoom({ role: 'presenter' });
    const own = document.querySelector<HTMLElement>(`[data-tile-id="${SELF_PEER}:cam"]`) as HTMLElement;
    expect(own).not.toBeNull();
    const menu = within(own).queryByRole('button', { name: /^Actions for/ });
    if (menu !== null) await user().click(menu); // the own tile has its view entries, never this one
    expect(screen.queryByRole('menuitem', { name: 'Request location' })).toBeNull();
    await openTileMenu(user());
    expect(screen.getByRole('menuitem', { name: 'Request location' })).toBeTruthy();
  });
});

describe('Room: geolocation, the target side', () => {
  it('a request opens the prompt and reads nothing from the browser until "Share my location"; then geo.grant goes to the asker with the position', async () => {
    const getCurrentPosition = stubGeolocation('fix');
    await mountRoom({ peerRole: 'presenter' });
    await serverSends('geo.request', { requestId: REQ });
    const dialog = screen.getByRole('alertdialog', { name: 'Share your location?' });
    expect(dialog.textContent).toContain('Bo is asking for your location');
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(framesOf('geo.grant')).toEqual([]);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Decline' })); // the safe answer has the focus
    await user().click(within(dialog).getByRole('button', { name: 'Share my location' }));
    await act(async () => {
      await settle(20);
    });
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    const grants = framesOf('geo.grant');
    expect(grants).toHaveLength(1);
    expect(grants[0]?.targetPeerId).toBe(OTHER_PEER);
    expect(grants[0]?.payload).toEqual({ requestId: REQ, position: { lat: 45.5, lon: 9.1, accuracy: 12, timestamp: 1_700_000_000_000 } });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(toasts().some((m) => m.startsWith('Location shared with'))).toBe(true);
  });

  it('Decline, Escape: geo.deny{denied}, the browser never asked', async () => {
    const getCurrentPosition = stubGeolocation('fix');
    await mountRoom({ peerRole: 'presenter' });
    const u = user();
    await serverSends('geo.request', { requestId: REQ });
    await u.click(screen.getByRole('button', { name: 'Decline' }));
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('geo.deny').map((f) => f.payload)).toEqual([{ requestId: REQ, reason: 'denied' }]);
    const second = '0190a5c2-7e00-7000-8000-0000000000a2';
    await serverSends('geo.request', { requestId: second });
    await u.keyboard('{Escape}');
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('geo.deny').map((f) => f.payload)).toEqual([{ requestId: REQ, reason: 'denied' }, { requestId: second, reason: 'denied' }]);
    expect(framesOf('geo.grant')).toEqual([]);
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it.each([
    ['denied', 'Your browser did not allow access'],
    ['unavailable', 'Your location is not available'],
    ['timeout', 'could not be read in time'],
  ] as const)('the browser says %s: geo.deny with that reason, a message for the user, no position sent', async (reason, text) => {
    stubGeolocation(reason);
    await mountRoom({ peerRole: 'presenter' });
    await serverSends('geo.request', { requestId: REQ });
    await user().click(screen.getByRole('button', { name: 'Share my location' }));
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('geo.deny').map((f) => f.payload)).toEqual([{ requestId: REQ, reason }]);
    expect(framesOf('geo.grant')).toEqual([]);
    expect(toasts().some((m) => m.includes(text))).toBe(true);
  });

  it('a duplicate of the same request id is ignored (one prompt, one answer); a request from a guest is ignored', async () => {
    await mountRoom({ peerRole: 'presenter' });
    await serverSends('geo.request', { requestId: REQ });
    await serverSends('geo.request', { requestId: REQ });
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    cleanup();
    await uninstallRoomRuntime();
    await mountRoom({ peerRole: 'guest' });
    await serverSends('geo.request', { requestId: REQ });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('the asker leaves while the prompt is open: the prompt goes', async () => {
    await mountRoom({ peerRole: 'presenter' });
    await serverSends('geo.request', { requestId: REQ });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await act(async () => {
      rig.mock.push(sock(), 'room.peer.left', { peerId: OTHER_PEER, reason: 'left' });
      await settle(20);
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(framesOf('geo.grant')).toEqual([]);
  });
});

describe('Room: geolocation with #clavis', () => {
  const peerCodec = async () => {
    const key = await ClavisKey.derive(parseClavisValue(KEY) as Uint8Array, ROOM);
    return createSealingRelayCodec(key);
  };

  async function mountWithKey(options: MountOptions): Promise<void> {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    await clavisService.capture(ROOM);
    await mountRoom(options);
  }

  it('the position of a grant leaves sealed: the frame carries a wrapper bound to the request and not one coordinate', async () => {
    stubGeolocation('fix');
    await mountWithKey({ peerRole: 'presenter' });
    await serverSends('geo.request', { requestId: REQ });
    await user().click(screen.getByRole('button', { name: 'Share my location' }));
    await act(async () => {
      await settle(50);
    });
    const grants = framesOf('geo.grant');
    expect(grants).toHaveLength(1);
    const position = grants[0]?.payload['position'] as Record<string, unknown>;
    expect(position['enc']).toBe('A256GCM');
    expect(JSON.stringify(grants[0])).not.toMatch(/45\.5|9\.1|1700000000000/);
    // and it opens with the key of the room, bound to THIS request id
    const key = await ClavisKey.derive(parseClavisValue(KEY) as Uint8Array, ROOM);
    const opened = await key.open('geo', REQ, position, 65536);
    expect(opened).toMatchObject({ ok: true, value: { lat: 45.5, lon: 9.1 } });
    expect(await key.open('geo', '0190a5c2-7e00-7000-8000-0000000000a9', position, 65536)).toMatchObject({ ok: false });
  });

  it('a sealed grant is opened and shown; a plaintext grant in a room with a key is refused (the card keeps waiting)', async () => {
    await mountWithKey({ role: 'presenter' });
    const u = user();
    await openTileMenu(u);
    await u.click(screen.getByRole('menuitem', { name: 'Request location' }));
    await act(async () => {
      await settle(20);
    });
    const requestId = framesOf('geo.request')[0]?.payload['requestId'] as string;
    const position = { lat: 45.5, lon: 9.1, accuracy: 12, timestamp: 1_700_000_000_000 };
    // plaintext, with other coordinates: the codec drops it, so it can never be the answer that the card keeps
    await serverSends('geo.grant', { requestId, position: { ...position, lat: 10, lon: 20 } });
    const sealed = (await (await peerCodec()).wrap?.({ id: REQ, type: 'geo.grant', payload: { requestId, position }, timestamp: 1 } as never)) as unknown as { payload: Record<string, unknown> };
    await serverSends('geo.grant', sealed.payload);
    // opening is WebCrypto (real asynchrony, not the fake clock)
    await vi.waitFor(() => {
      expect(document.querySelector('.ae-geo-cards')?.textContent ?? '').toContain('45.500000, 9.100000');
    });
    expect(document.body.textContent).not.toContain('10.000000');
  });
});

describe('Room: geolocation, lifetime', () => {
  it('the engine exists with the visit and is gone with it: no pending prompt, no listener left', async () => {
    const r = await mountRoom({ peerRole: 'presenter' });
    expect(getGeo().active).toBe(true);
    await serverSends('geo.request', { requestId: REQ });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    cleanup(); // the page unmounts: the visit is released
    await act(async () => {
      await settle(2000);
    });
    expect(getGeo().active).toBe(false);
    expect(r.runtime.bus.listenerCount('geo.request')).toBe(0);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
