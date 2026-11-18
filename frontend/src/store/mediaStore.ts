import { createStore, useStore } from 'zustand';

import type {
  DeviceLists,
  MediaRole,
  PermissionKind,
  PermissionState,
  RecordingState,
} from '../core/events/EventBus';
import type { NoiseMode, VbgMode } from './settingsStore';

export interface LocalTrackView {
  /** Reference only: LocalMedia in core owns the lifecycle and calls `track.stop()`. */
  stream: MediaStream | null;
  enabled: boolean;
}

export interface MediaState {
  devices: DeviceLists;
  /** `null` = system default. Persisted through settingsStore by `bindings.ts`. */
  selected: { mic: string | null; cam: string | null; speaker: string | null };
  local: Record<MediaRole, LocalTrackView>;
  effects: { vbg: VbgMode; vbgImageId: string | null; noise: NoiseMode };
  recording: { state: RecordingState; startedAt: number | null; mime: string | null };
  ptt: { enabled: boolean; pressed: boolean };
  /** What the user asked for with the mic toggle. `local.mic.enabled` is what is on the air: they differ only under push-to-talk, where the gate decides. */
  micWanted: boolean;
  permissions: Record<PermissionKind, PermissionState>;

  setDevices(devices: DeviceLists): void;
  select(patch: Partial<MediaState['selected']>): void;
  setLocalTrack(role: MediaRole, stream: MediaStream | null, enabled: boolean, wanted?: boolean): void;
  setEffect(effect: 'vbg', value: VbgMode, imageId?: string | null): void;
  setEffect(effect: 'noise', value: NoiseMode): void;
  setRecording(state: RecordingState, startedAt?: number | null, mime?: string | null): void;
  setPtt(patch: Partial<MediaState['ptt']>): void;
  setPermission(kind: PermissionKind, state: PermissionState): void;
  reset(): void;
}

const initial = () => ({
  devices: { audioinput: [], videoinput: [], audiooutput: [] } as DeviceLists,
  selected: { mic: null, cam: null, speaker: null } as MediaState['selected'],
  local: {
    mic: { stream: null, enabled: false },
    cam: { stream: null, enabled: false },
    screen: { stream: null, enabled: false },
  } as Record<MediaRole, LocalTrackView>,
  effects: { vbg: 'off', vbgImageId: null, noise: 'off' } as MediaState['effects'],
  recording: { state: 'idle', startedAt: null, mime: null } as MediaState['recording'],
  ptt: { enabled: false, pressed: false },
  micWanted: false,
  permissions: { audio: 'unknown', video: 'unknown', screen: 'unknown' } as Record<PermissionKind, PermissionState>,
});

export const mediaStore = createStore<MediaState>()((set) => ({
  ...initial(),
  setDevices: (devices) => {
    set({ devices });
  },
  select: (patch) => {
    set((s) => ({
      selected: {
        mic: patch.mic === undefined ? s.selected.mic : patch.mic,
        cam: patch.cam === undefined ? s.selected.cam : patch.cam,
        speaker: patch.speaker === undefined ? s.selected.speaker : patch.speaker,
      },
    }));
  },
  setLocalTrack: (role, stream, enabled, wanted) => {
    set((s) => ({
      local: { ...s.local, [role]: { stream, enabled: stream !== null && enabled } },
      micWanted: role === 'mic' ? stream !== null && (wanted ?? enabled) : s.micWanted,
    }));
  },
  setEffect: ((effect: 'vbg' | 'noise', value: string, imageId?: string | null) => {
    set((s) =>
      effect === 'vbg'
        ? { effects: { ...s.effects, vbg: value as VbgMode, vbgImageId: imageId === undefined ? s.effects.vbgImageId : imageId } }
        : { effects: { ...s.effects, noise: value as NoiseMode } },
    );
  }),
  setRecording: (state, startedAt, mime) => {
    set((s) => ({
      recording:
        state === 'idle'
          ? { state, startedAt: null, mime: null }
          : { state, startedAt: startedAt ?? s.recording.startedAt, mime: mime ?? s.recording.mime },
    }));
  },
  setPtt: (patch) => {
    set((s) => ({ ptt: { ...s.ptt, ...patch } }));
  },
  setPermission: (kind, state) => {
    set((s) => ({ permissions: { ...s.permissions, [kind]: state } }));
  },
  reset: () => {
    set(initial());
  },
}));

export function useMediaStore<T>(selector: (s: MediaState) => T): T {
  return useStore(mediaStore, selector);
}
