/** Test helpers of the player suites (not imported by production code). */
import { vi, type Mock } from 'vitest';

import type { PlayerApi, PlayerOutcome } from '../../app/services';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { toastQueue } from '../../ui/toastQueue';
import { initI18n, resetI18n } from '../../i18n';
import { shareVideoStore } from './shareState';
import buttons from '../../../public/lang/en/buttons.json';
import dialogs from '../../../public/lang/en/dialogs.json';
import labels from '../../../public/lang/en/labels.json';
import toasts from '../../../public/lang/en/toasts.json';
import tooltips from '../../../public/lang/en/tooltips.json';

export type MockedPlayer = { [K in keyof PlayerApi]: PlayerApi[K] extends (...a: infer A) => infer R ? Mock<(...a: A) => R> : PlayerApi[K] };

export function mockPlayer(outcome: PlayerOutcome = { ok: true }): MockedPlayer {
  return {
    active: true,
    open: vi.fn<PlayerApi['open']>(() => Promise.resolve(outcome)),
    close: vi.fn<PlayerApi['close']>(() => Promise.resolve(outcome)),
    dismiss: vi.fn<PlayerApi['dismiss']>(() => {
      collabStore.getState().setPlayer(null);
    }),
  };
}

/** Loads the real English catalogs (`public/lang/en`): error codes (`translateError`) need them. `resetPlayerState` unloads them. */
export async function loadEnglish(): Promise<void> {
  const catalogs: Record<string, Record<string, string>> = { buttons, dialogs, labels, toasts, tooltips };
  await initI18n({
    supported: ['en'],
    storage: null,
    search: '',
    languages: [],
    root: null,
    loader: (_language, namespace) => Promise.resolve(catalogs[namespace] ?? {}),
  });
}

export function resetPlayerState(): void {
  collabStore.getState().reset();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null });
  shareVideoStore.getState().close();
  toastQueue.clear();
  resetI18n();
}

/** `me` plus the given others in the stores. */
export function seedPeers(...others: string[]): void {
  roomStore.setState({ selfPeerId: 'me', connection: 'joined', roomId: 'room-1' });
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), others.map((id) => peerInfo(id, { displayName: `N-${id}` })));
}

export function toastTexts(): string[] {
  return toastQueue.getSnapshot().map((t) => t.message);
}

/**
 * happy-dom reports every `<iframe src>` as a failed page load unless page loading is on. This turns it on and answers every page with an
 * empty one (never the network); returns the restore function.
 */
export function stubFramePages(): () => void {
  const settings = (window as unknown as { happyDOM: { settings: { enableIframePageLoading: boolean; fetch: { interceptor?: unknown } } } }).happyDOM.settings;
  const before = { enable: settings.enableIframePageLoading, interceptor: settings.fetch.interceptor };
  settings.enableIframePageLoading = true;
  settings.fetch.interceptor = { beforeAsyncRequest: () => Promise.resolve(new Response('', { status: 200, headers: { 'content-type': 'text/html' } })) };
  return () => {
    settings.enableIframePageLoading = before.enable;
    settings.fetch.interceptor = before.interceptor;
  };
}

/** Stubs the playback API that happy-dom does not implement; returns the spies. */
export function stubMedia(play: () => Promise<void> = () => Promise.resolve()) {
  const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;
  const spies = { play: vi.fn(play), pause: vi.fn(), load: vi.fn() };
  for (const [name, fn] of Object.entries(spies)) Object.defineProperty(proto, name, { configurable: true, writable: true, value: fn });
  return spies;
}
