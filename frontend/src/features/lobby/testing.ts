/** Test helpers of the lobby suites (not imported by production code). */
import { act } from '@testing-library/react';
import { vi, type Mock } from 'vitest';

import { setLobbyService, type LobbyOutcome, type LobbyService } from '../../app/services';
import type { LobbyEntry, Role } from '../../core/signaling/protocol.gen';
import { roomStore } from '../../store/roomStore';
import { peersStore } from '../../store/peersStore';
import { mediaStore } from '../../store/mediaStore';
import { peerInfo, welcome } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { toastQueue } from '../../ui/toastQueue';

export type FakeLobby = { [K in keyof LobbyService]: Mock<LobbyService[K]> };

/** Installs a lobby facade whose commands answer `outcome` (default `{ ok: true }`). */
export function installLobby(outcome: LobbyOutcome = { ok: true }): FakeLobby {
  const answer = () => Promise.resolve(outcome);
  const fake: FakeLobby = { accept: vi.fn(answer), reject: vi.fn(answer), acceptAll: vi.fn(answer), rejectAll: vi.fn(answer), setEnabled: vi.fn(answer) };
  setLobbyService(fake);
  return fake;
}

export function resetLobbyState(): void {
  setLobbyService(null);
  toastQueue.clear();
  uiStore.getState().resetRoom();
  peersStore.getState().reset();
  mediaStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null, clockOffsetMs: 0 });
}

export const entry = (peerId: string, over: Partial<LobbyEntry> = {}): LobbyEntry => ({ peerId, displayName: `Name ${peerId}`, waitingSince: 1_000_000, authenticated: false, ...over });

/** The local user in a joined room with `role`, the server having the lobby (or not), and the given people waiting. */
export function seedLobby(role: Role, waiting: LobbyEntry[] = [], over: { lobbyEnabled?: boolean; feature?: boolean } = {}): void {
  act(() => {
    const w = welcome();
    roomStore.getState().setSession('me', { features: { ...w.features, lobby: over.feature ?? true }, limits: w.limits, server: w.server, identity: w.identity }, 0);
    roomStore.setState({ connection: 'joined', role, selfPeerId: 'me', roomId: 'room-1', lobbyEnabled: over.lobbyEnabled ?? true, lobbyWaiting: waiting });
    peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me', role }), []);
  });
}

export function toastTexts(): string[] {
  return toastQueue.getSnapshot().map((t) => t.message);
}

/** Loads the given `error.*` texts (toasts namespace) so that `translateError` has something to say. */
export async function installErrorTexts(texts: Record<string, string>): Promise<void> {
  const { initI18n } = await import('../../i18n');
  await initI18n({
    supported: ['en'],
    storage: null,
    search: '',
    languages: [],
    root: document.createElement('html'),
    loader: (_language, namespace) => Promise.resolve(namespace === 'toasts' ? texts : {}),
  });
}
