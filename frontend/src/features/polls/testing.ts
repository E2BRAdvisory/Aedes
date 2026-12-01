/** Test helpers of the polls suites (not imported by production code). */
import { vi, type Mock } from 'vitest';

import type { PollCreateOutcome, PollOutcome, PollsApi } from '../../app/services';
import type { PollView } from '../../core/signaling/protocol.gen';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { peerInfo, welcome } from '../../store/testing';
import { toastQueue } from '../../ui/toastQueue';
import { initI18n, resetI18n } from '../../i18n';
import buttons from '../../../public/lang/en/buttons.json';
import dialogs from '../../../public/lang/en/dialogs.json';
import labels from '../../../public/lang/en/labels.json';
import toasts from '../../../public/lang/en/toasts.json';
import tooltips from '../../../public/lang/en/tooltips.json';

export type MockedPolls = { [K in keyof PollsApi]: PollsApi[K] extends (...a: infer A) => infer R ? Mock<(...a: A) => R> : PollsApi[K] };

export function mockPolls(over: { create?: PollCreateOutcome; vote?: PollOutcome; close?: PollOutcome; remove?: PollOutcome } = {}): MockedPolls {
  const ok: PollOutcome = { ok: true };
  return {
    active: true,
    create: vi.fn<PollsApi['create']>(() => Promise.resolve(over.create ?? { ok: true, pollId: 'p-new' })),
    vote: vi.fn<PollsApi['vote']>(() => Promise.resolve(over.vote ?? ok)),
    close: vi.fn<PollsApi['close']>(() => Promise.resolve(over.close ?? ok)),
    remove: vi.fn<PollsApi['remove']>(() => Promise.resolve(over.remove ?? ok)),
  };
}

/** Loads the real English catalogs (`public/lang/en`): error codes (`translateError`) need them. `resetPollsState` unloads them. */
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

export function resetPollsState(): void {
  collabStore.getState().reset();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null, role: null });
  uiStore.setState({ panels: [] });
  toastQueue.clear();
  resetI18n();
}

/** A room where the local user is `me`, with the polls feature on (and the limits of the server). */
export function seedRoom(role: 'guest' | 'presenter' | 'host' = 'guest', limits: Partial<{ pollMaxPerRoom: number; pollMaxOptions: number }> = {}): void {
  const w = welcome();
  roomStore.setState({
    selfPeerId: 'me',
    connection: 'joined',
    roomId: 'room-1',
    role,
    serverInfo: { features: w.features, limits: { ...w.limits, pollMaxPerRoom: 20, pollMaxOptions: 10, ...limits }, server: w.server, identity: w.identity },
  });
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me', role }), []);
}

export const POLL_ID = (n: number): string => `0190a5c2-7e00-7000-8000-${String(n).padStart(12, '0')}`;

export function pollView(n: number, over: Partial<PollView> = {}): PollView {
  return {
    id: POLL_ID(n),
    question: `Question ${n}?`,
    anonymous: false,
    open: true,
    createdAt: n,
    creatorName: 'Alice',
    isMine: false,
    myVote: -1,
    totalVotes: 0,
    options: [
      { text: 'Yes', votes: 0 },
      { text: 'No', votes: 0 },
    ],
    ...over,
  };
}

export function toastTexts(): string[] {
  return toastQueue.getSnapshot().map((t) => t.message);
}
