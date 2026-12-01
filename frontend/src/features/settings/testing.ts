/** Test helpers of the settings suites (not imported by production code). */
import { act } from '@testing-library/react';

import {
  nullMediaCommands,
  nullRoomCommands,
  services,
  setCaptions,
  setLobbyService,
  setModerationService,
  setRecording,
  setSettingsCommands,
  type LobbyOutcome,
  type LobbyService,
  type MediaCommands,
  type ModerationOutcome,
  type ModerationService,
  type RoomCommands,
  type SettingsCommands,
} from '../../app/services';
import type { Features, Role } from '../../core/signaling/protocol.gen';
import { initI18n, resetI18n } from '../../i18n';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { DEFAULT_SETTINGS, settingsStore } from '../../store/settingsStore';
import { uiStore } from '../../store/uiStore';
import { peerInfo, welcome } from '../../store/testing';
import { toastQueue } from '../../ui/toastQueue';
import { moderationDialogStore } from '../moderation/dialogState';
import { settingsTabStore } from './settingsTab';
import buttons from '../../../public/lang/en/buttons.json';
import dialogs from '../../../public/lang/en/dialogs.json';
import labels from '../../../public/lang/en/labels.json';
import toasts from '../../../public/lang/en/toasts.json';
import tooltips from '../../../public/lang/en/tooltips.json';
import { vi, type Mock } from 'vitest';

/** Loads the real English catalogs: error codes (`translateError`) need them. `resetSettingsState` unloads them. */
export async function loadEnglish(storage: Storage | null = null): Promise<void> {
  const catalogs: Record<string, Record<string, string>> = { buttons, dialogs, labels, toasts, tooltips };
  await initI18n({ supported: ['en'], storage, search: '', languages: [], root: null, loader: (_language, namespace) => Promise.resolve(catalogs[namespace] ?? {}) });
}

export function resetSettingsState(): void {
  settingsStore.setState({ ...DEFAULT_SETTINGS, devices: { ...DEFAULT_SETTINGS.devices }, disabledShortcuts: [] });
  settingsTabStore.setState({ tab: 'video' });
  collabStore.getState().reset();
  mediaStore.getState().reset();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null });
  uiStore.getState().resetRoom();
  moderationDialogStore.getState().close();
  toastQueue.clear();
  setModerationService(null);
  setLobbyService(null);
  setSettingsCommands(null);
  setCaptions(null);
  setRecording(null);
  services.media = nullMediaCommands;
  services.room = nullRoomCommands;
  localStorage.clear();
  resetI18n();
}

/** The server features of a test room; `over` replaces whole entries. */
export function featuresOf(over: Partial<Features> = {}): Features {
  return { ...welcome().features, captions: { webSpeech: true, whisper: { enabled: false } } as Features['captions'], ...over };
}

/** `me` with `role` in a joined room whose server has `features`. */
export function seedRoom(role: Role, features: Features = featuresOf(), name = 'Me'): void {
  act(() => {
    roomStore.setState({
      connection: 'joined',
      role,
      selfPeerId: 'me',
      roomId: 'room-1',
      mainRoomId: 'room-1',
      serverInfo: { features, limits: {}, server: {}, identity: { authenticated: false, kind: 'anonymous', nameLocked: false, presenterHint: false } } as never,
    });
    peersStore.getState().setPeers(peerInfo('me', { displayName: name, role }), []);
  });
}

export function toastTexts(): string[] {
  return toastQueue.getSnapshot().map((t) => t.message);
}

export type MockedSettingsCommands = { [K in keyof SettingsCommands]: Mock<SettingsCommands[K]> };

export function installSettingsCommands(outcome: ModerationOutcome = { ok: true }): MockedSettingsCommands {
  const mock: MockedSettingsCommands = {
    setVideoQuality: vi.fn<SettingsCommands['setVideoQuality']>(() => Promise.resolve()),
    setNoiseSuppressionForAll: vi.fn<SettingsCommands['setNoiseSuppressionForAll']>(() => Promise.resolve(outcome)),
  };
  setSettingsCommands(mock);
  return mock;
}

export type MockedLobbyService = { [K in keyof LobbyService]: Mock<LobbyService[K]> };

/** The lobby facade of P5-T12 (the Room tab turns the lobby on and off through it); every command answers `outcome`. */
export function installLobbyService(outcome: LobbyOutcome = { ok: true }): MockedLobbyService {
  const answer = () => Promise.resolve(outcome);
  const mock: MockedLobbyService = { accept: vi.fn(answer), reject: vi.fn(answer), acceptAll: vi.fn(answer), rejectAll: vi.fn(answer), setEnabled: vi.fn(answer) };
  setLobbyService(mock);
  return mock;
}

export type MockedModeration = { [K in keyof ModerationService]: Mock<ModerationService[K]> };

export function installModeration(outcome: ModerationOutcome = { ok: true }): MockedModeration {
  const ok = () => Promise.resolve(outcome);
  const mock: MockedModeration = {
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

export function installRoomCommands(rename?: RoomCommands['rename']): { rename: Mock<NonNullable<RoomCommands['rename']>> } {
  const fn = vi.fn<NonNullable<RoomCommands['rename']>>(rename ?? (() => Promise.resolve({ ok: true as const })));
  services.room = { ...nullRoomCommands, rename: fn };
  return { rename: fn };
}

export function installMediaCommands(over: Partial<MediaCommands> = {}): { [K in keyof MediaCommands]: Mock<MediaCommands[K]> } {
  const mock = {
    support: vi.fn<MediaCommands['support']>(() => ({ screen: true, speaker: true })),
    setMicEnabled: vi.fn<MediaCommands['setMicEnabled']>(() => Promise.resolve()),
    startCam: vi.fn<MediaCommands['startCam']>(() => Promise.resolve()),
    stopCam: vi.fn<MediaCommands['stopCam']>(() => Promise.resolve()),
    startScreen: vi.fn<MediaCommands['startScreen']>(() => Promise.resolve()),
    stopScreen: vi.fn<MediaCommands['stopScreen']>(() => Promise.resolve()),
    selectDevice: vi.fn<MediaCommands['selectDevice']>(() => Promise.resolve()),
    swapCamera: vi.fn<MediaCommands['swapCamera']>(() => Promise.resolve()),
    ...over,
  } as { [K in keyof MediaCommands]: Mock<MediaCommands[K]> };
  services.media = mock;
  return mock;
}
