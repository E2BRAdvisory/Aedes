/** Test helpers of the Spatium suites (not imported by production code). */
import { vi, type Mock } from 'vitest';

import type { MediaTools } from '../../app/services';

export interface FakeStream {
  id: string;
  stopSpy: ReturnType<typeof vi.fn>;
  audio: number;
  /** Simulates `addtrack` / `removetrack` of an audio track on the live stream (same object, as the real engine does). */
  addAudio: () => void;
  removeAudio: () => void;
}

/** A stand-in for a MediaStream: only what the feature may call (`getAudioTracks`) plus a spy proving nobody stops tracks. */
export function fakeStream(id = 's', audio = 0): MediaStream & FakeStream {
  const stopSpy = vi.fn();
  const stream = {
    id,
    audio,
    stopSpy,
    addAudio: () => {
      stream.audio += 1;
    },
    removeAudio: () => {
      stream.audio = Math.max(0, stream.audio - 1);
    },
    getAudioTracks: () => Array.from({ length: stream.audio }, () => ({ stop: stopSpy })),
    getTracks: () => [{ stop: stopSpy }],
  } as unknown as MediaStream & FakeStream;
  return stream;
}

/**
 * happy-dom type-checks `srcObject` against its own MediaStream: replace the accessor with a plain one for the test and
 * make `play()` configurable. Call `vi.restoreAllMocks()`-style cleanup is automatic (`restoreMocks`), the accessor is
 * restored by the returned function.
 */
export function installMediaStubs(play: () => Promise<void> = () => Promise.resolve()): { restore: () => void; playSpy: Mock<() => Promise<void>> } {
  const proto = HTMLMediaElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'srcObject');
  const values = new WeakMap<object, unknown>();
  Object.defineProperty(proto, 'srcObject', {
    configurable: true,
    get(this: object) {
      return values.get(this) ?? null;
    },
    set(this: object, value: unknown) {
      values.set(this, value);
    },
  });
  const playSpy = vi.fn(play);
  const originalPlay = Object.getOwnPropertyDescriptor(proto, 'play');
  Object.defineProperty(proto, 'play', { configurable: true, writable: true, value: playSpy });
  return {
    playSpy,
    restore: () => {
      if (original) Object.defineProperty(proto, 'srcObject', original);
      else Reflect.deleteProperty(proto, 'srcObject');
      if (originalPlay) Object.defineProperty(proto, 'play', originalPlay);
    },
  };
}

/** Media tools that do nothing and succeed (injected with `setMediaTools`); `over` replaces any part. Every call is a spy. */
export function fakeMediaTools(over: Partial<MediaTools> = {}): MediaTools {
  const fullscreenListeners = new Set<() => void>();
  let fullscreen: Element | null = null;
  return {
    videoPip: { isSupported: () => true, isActive: () => false, toggle: vi.fn(() => Promise.resolve({ ok: true as const, active: true })) },
    documentPip: { isSupported: () => true, isOpen: () => false, subscribe: () => () => undefined, getContainer: () => null, open: vi.fn(() => Promise.resolve({ ok: true as const })), close: vi.fn(), dispose: vi.fn() },
    wakeLock: {
      isSupported: () => true,
      getState: () => 'off' as const,
      isManual: () => false,
      subscribe: () => () => undefined,
      setManual: vi.fn(() => Promise.resolve()),
      setAuto: vi.fn(() => Promise.resolve()),
      dispose: vi.fn(),
    },
    fullscreen: {
      isSupported: () => true,
      isActive: () => fullscreen !== null,
      toggle: vi.fn((el: HTMLElement | null) => {
        fullscreen = fullscreen ? null : el;
        fullscreenListeners.forEach((l) => {
          l();
        });
        return Promise.resolve({ ok: true as const, active: fullscreen !== null });
      }),
      subscribe: (cb) => {
        fullscreenListeners.add(cb);
        return () => fullscreenListeners.delete(cb);
      },
      current: () => fullscreen,
    },
    snapshot: {
      video: vi.fn(() => Promise.resolve({ ok: true as const, blob: new Blob(['x']) })),
      room: vi.fn(() => Promise.resolve({ ok: true as const, blob: new Blob(['x']) })),
      fileName: vi.fn(() => 'room-tile-1.png'),
      download: vi.fn(),
    },
    isEmbedded: () => false,
    ...over,
  };
}
