import { describe, expect, it } from 'vitest';

import { Base64URL32Pattern } from '../core/signaling/protocol.gen';
import { isValidRoomId } from './joinParams';
import { containsAdultWord, generateClavis, generateSlug, type RandomBytes } from './slug';

const seq = (values: number[]): RandomBytes => {
  let i = 0;
  return (n) => Uint8Array.from({ length: n }, () => values[i++ % values.length] ?? 0);
};

describe('generateSlug', () => {
  it('has the ae-xxxx-xxxx shape and is a valid room id', () => {
    for (let i = 0; i < 200; i++) {
      const s = generateSlug();
      expect(s).toMatch(/^ae-[a-z2-9]{4}-[a-z2-9]{4}$/);
      expect(isValidRoomId(s)).toBe(true);
    }
  });
  it('regenerates when a slug contains a filtered word', () => {
    // each block reads 8 bytes: indexes 15, 4, 20, 15 = "sexs" (filtered), then 0..3 = "abcd"
    const draws = [15, 4, 20, 15, 0, 0, 0, 0, 15, 4, 20, 15, 0, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0, 0];
    const slug = generateSlug(seq(draws));
    expect(containsAdultWord(slug)).toBe(false);
    expect(slug).toBe('ae-abcd-abcd');
  });
  it('detects a filtered word across the dash and ignores case', () => {
    expect(containsAdultWord('ae-xxxb-cdef')).toBe(true);
    expect(containsAdultWord('ae-abpo-RNxy')).toBe(true);
    expect(containsAdultWord('ae-abcd-efgh')).toBe(false);
  });
});

describe('generateClavis', () => {
  it('is 32 bytes of unpadded base64url matching the generated pattern', () => {
    const k = generateClavis();
    expect(new RegExp(Base64URL32Pattern).test(k)).toBe(true);
    expect(k).toHaveLength(43);
  });
});
