/** Helpers of the prejoin suites (not imported by production code). */
import { vi } from 'vitest';

import type { PrejoinMedia, PrejoinNotice } from '../../app/services';

export interface FakeMedia extends PrejoinMedia {
  notify: (notice: PrejoinNotice) => void;
  listeners: number;
  spies: {
    startMic: ReturnType<typeof vi.fn>;
    startCam: ReturnType<typeof vi.fn>;
    setMicEnabled: ReturnType<typeof vi.fn>;
    setCamEnabled: ReturnType<typeof vi.fn>;
    selectDevice: ReturnType<typeof vi.fn>;
    releasePreview: ReturnType<typeof vi.fn>;
    refreshDevices: ReturnType<typeof vi.fn>;
  };
}

export function fakeMedia(): FakeMedia {
  const listeners = new Set<(n: PrejoinNotice) => void>();
  const spies = {
    startMic: vi.fn(() => Promise.resolve()),
    startCam: vi.fn(() => Promise.resolve()),
    setMicEnabled: vi.fn(),
    setCamEnabled: vi.fn(),
    selectDevice: vi.fn(() => Promise.resolve()),
    releasePreview: vi.fn(),
    refreshDevices: vi.fn(() => Promise.resolve()),
  };
  const media: FakeMedia = {
    ...spies,
    spies,
    notify: (notice) => {
      for (const l of [...listeners]) l(notice);
    },
    get listeners() {
      return listeners.size;
    },
    onNotice: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return media;
}
