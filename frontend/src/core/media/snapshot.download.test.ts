import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadBlob } from './snapshot';

let revoked: string[];
beforeEach(() => {
  vi.useFakeTimers();
  revoked = [];
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:one');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => {
    revoked.push(u);
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('downloadBlob object URL lifetime', () => {
  const doc = (): Document => {
    const d = document.implementation.createHTMLDocument('x');
    return d;
  };

  it('snapshots keep the old behaviour: revoked on the next tick', () => {
    downloadBlob(new Blob(['x']), 's.png', doc());
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(revoked).toEqual(['blob:one']);
  });

  it('a big file (a recording) is revoked only after the given delay', () => {
    downloadBlob(new Blob(['x']), 'r.webm', doc(), 60_000);
    vi.advanceTimersByTime(59_999);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(revoked).toEqual(['blob:one']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a negative delay is treated as zero', () => {
    downloadBlob(new Blob(['x']), 'r.webm', doc(), -5);
    vi.advanceTimersByTime(0);
    expect(revoked).toEqual(['blob:one']);
  });
});
