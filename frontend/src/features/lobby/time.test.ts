import { describe, expect, it } from 'vitest';

import { formatWait } from './time';

describe('formatWait', () => {
  it.each([
    [0, '0:00'],
    [999, '0:00'],
    [1000, '0:01'],
    [61_000, '1:01'],
    [599_000, '9:59'],
    [3_599_000, '59:59'],
    [3_600_000, '1:00:00'],
    [3_723_000, '1:02:03'],
  ])('%i ms reads %s', (ms, text) => {
    expect(formatWait(ms)).toBe(text);
  });

  it('a negative, NaN or infinite duration reads zero (a clock offset can put the server ahead)', () => {
    expect(formatWait(-5000)).toBe('0:00');
    expect(formatWait(Number.NaN)).toBe('0:00');
    expect(formatWait(Number.POSITIVE_INFINITY)).toBe('0:00');
  });
});
