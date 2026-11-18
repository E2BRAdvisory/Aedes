/** Test helpers of the moderation suites (not imported by production code). */
import { vi, type Mock } from 'vitest';

import { setModerationService, type ModerationOutcome, type ModerationService } from '../../app/services';
import { moderationDialogStore } from './dialogState';
import { moderationStore } from '../../store/moderationStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { toastQueue } from '../../ui/toastQueue';
import { peerInfo } from '../../store/testing';
import type { PeerInfo, Role } from '../../core/signaling/protocol.gen';
import { act } from '@testing-library/react';

export type MockedService = { [K in keyof ModerationService]: Mock<ModerationService[K]> };

export function installService(outcome: ModerationOutcome = { ok: true }): MockedService {
  const ok = () => Promise.resolve(outcome);
  const mock: MockedService = {
    mute: vi.fn(ok),
    hide: vi.fn(ok),
    stopScreen: vi.fn(ok),
    kick: vi.fn(ok),
    ban: vi.fn(ok),
    ejectAll: vi.fn(ok),
    setRoomLock: vi.fn(ok),
    setJoinLock: vi.fn(ok),
  };
  setModerationService(mock);
  return mock;
}

export function resetModerationState(): void {
  setModerationService(null);
  toastQueue.clear();
  moderationDialogStore.getState().close();
  moderationStore.setState({ notices: [], end: null });
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null });
}

/** Seeds the stores: the local user (`me`) with `selfRole` and the given others. */
export function seedRoom(selfRole: Role, others: PeerInfo[]): void {
  act(() => {
    roomStore.setState({ connection: 'joined', role: selfRole, selfPeerId: 'me', roomId: 'room-1' });
    peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me', role: selfRole }), others);
  });
}

export const other = (peerId: string, role: Role, over: Partial<PeerInfo> = {}): PeerInfo => peerInfo(peerId, { displayName: `N-${peerId}`, role, ...over });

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
