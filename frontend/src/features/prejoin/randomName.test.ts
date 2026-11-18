import { describe, expect, it } from 'vitest';

import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';
import { sanitizeName } from '../../app/joinParams';
import { randomName, secureRandom } from './randomName';

describe('randomName', () => {
  it('is deterministic for a given source and covers both ends of each list', () => {
    expect(randomName(() => 0)).toBe(randomName(() => 0));
    expect(randomName(() => 0)).not.toBe(randomName(() => 0.999999));
  });

  it('always yields a valid display name', () => {
    for (let i = 0; i < 200; i++) {
      const name = randomName();
      expect(sanitizeName(name)).toBe(name);
      expect(Array.from(name).length).toBeLessThanOrEqual(DisplayNameMaxLen);
      expect(name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    }
  });

  it('secureRandom stays in [0, 1)', () => {
    for (let i = 0; i < 100; i++) {
      const v = secureRandom();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
