import { describe, expect, it } from 'vitest';
import * as gen from './protocol.gen';

const numeric = Object.entries(gen as Record<string, unknown>).filter(
  (e): e is [string, number] => typeof e[1] === 'number',
);

describe('protocol.gen numeric constants', () => {
  it('FileBytesMaxDefault is 2 GiB (JS 2 << 30 would be negative)', () => {
    expect(gen.FileBytesMaxDefault).toBe(2 * 1024 ** 3);
  });

  it('exports numeric constants', () => {
    expect(numeric.length).toBeGreaterThan(20);
  });

  it.each(numeric)('%s is a finite safe number', (_name, value) => {
    expect(Number.isFinite(value)).toBe(true);
    expect(Math.abs(value)).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
  });

  // sentinels that are negative on purpose; every other constant is a size, a limit or a duration
  const SENTINELS = new Set(['BreakoutMainRoomIndex', 'PollRetractVote']);
  it.each(numeric.filter(([n]) => !SENTINELS.has(n)))('%s (size or limit) is not negative', (_name, value) => {
    expect(value).toBeGreaterThanOrEqual(0);
  });
});
