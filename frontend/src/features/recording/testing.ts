/** Test helpers of the recording suites (not imported by production code). */
import { act } from '@testing-library/react';

import { setRecording, type RecordingApi, type RecordingSnapshot } from '../../app/services';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { recordingStore } from '../../store/recordingStore';
import { roomStore } from '../../store/roomStore';
import type { RecordingState } from '../../core/events/EventBus';

export interface FakeRecording extends RecordingApi {
  calls: string[];
  snapshot: RecordingSnapshot;
  elapsed: number;
  screen: boolean;
  available: boolean;
  /** What `start` resolves with, and a gate to keep it pending. */
  startGate: Promise<void> | null;
  emit(): void;
}

export function fakeRecording(over: Partial<Pick<FakeRecording, 'screen' | 'available'>> = {}): FakeRecording {
  const listeners = new Set<() => void>();
  const f: FakeRecording = {
    calls: [],
    snapshot: { state: 'idle', source: null, mode: null, mime: null },
    elapsed: 0,
    screen: over.screen ?? true,
    available: over.available ?? true,
    startGate: null,
    emit: () => {
      for (const l of [...listeners]) l();
    },
    support: () => ({ available: f.available, screen: f.screen }),
    getSnapshot: () => f.snapshot,
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    elapsedMs: () => f.elapsed,
    start: async (source) => {
      f.calls.push(`start:${source}`);
      if (f.startGate !== null) await f.startGate;
      return { ok: true, source, mime: 'video/webm', mode: 'disk' };
    },
    pause: () => {
      f.calls.push('pause');
      return true;
    },
    resume: () => {
      f.calls.push('resume');
      return true;
    },
    stop: () => {
      f.calls.push('stop');
      return Promise.resolve(null);
    },
    finishForExit: () => Promise.resolve(),
    toggle: () => Promise.resolve(),
    onLocalTrack: () => undefined,
  };
  setRecording(f);
  return f;
}

export function setRecordingState(state: RecordingState, startedAt = 1): void {
  act(() => {
    mediaStore.getState().setRecording(state, startedAt, 'video/webm');
  });
}

export function resetRecordingState(): void {
  setRecording(null);
  mediaStore.getState().reset();
  peersStore.getState().reset();
  recordingStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null });
}

export function allowRecording(on = true): void {
  act(() => {
    roomStore.setState({ serverInfo: { features: { recording: on } } as never });
  });
}
