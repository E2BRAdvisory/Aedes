import { describe, expect, it } from 'vitest';

import { clampRoomCount, codePoints, pruneAssignments, resizeNames, setupProblems, shuffleAssignments } from './assign';

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${String(i)}`);
/** A deterministic generator (mulberry32). */
const seeded = (seed: number): (() => number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('shuffleAssignments', () => {
  it('assigns everyone, evenly (the sizes differ by one at most), to rooms that exist', () => {
    for (const [people, rooms] of [[1, 1], [5, 2], [7, 3], [20, 20], [64, 7], [3, 20]] as const) {
      const out = shuffleAssignments(ids(people), rooms, seeded(people * 31 + rooms));
      expect(Object.keys(out)).toHaveLength(people);
      const sizes = Array.from({ length: rooms }, (_, r) => Object.values(out).filter((v) => v === r).length);
      expect(Object.values(out).every((v) => v >= 0 && v < rooms)).toBe(true);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
  });

  it('is a real shuffle: different seeds give different rooms to the same person, the same seed the same result', () => {
    const a = shuffleAssignments(ids(12), 3, seeded(1));
    const b = shuffleAssignments(ids(12), 3, seeded(1));
    const c = shuffleAssignments(ids(12), 3, seeded(2));
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('survives the extremes of the generator (0 and the largest value below 1)', () => {
    for (const edge of [0, 0.9999999999999999]) {
      const out = shuffleAssignments(ids(6), 2, () => edge);
      expect(Object.keys(out).sort()).toEqual(ids(6));
    }
  });

  it('assigns at most 64 people (the limit of the hub), and nobody at all to no room', () => {
    expect(Object.keys(shuffleAssignments(ids(100), 4, seeded(3)))).toHaveLength(64);
    expect(shuffleAssignments([], 3)).toEqual({});
  });
});

describe('the rest of the setup rules', () => {
  it('pruneAssignments drops what points at a room that no longer exists', () => {
    expect(pruneAssignments({ a: 0, b: 1, c: 2, d: -1 }, 2)).toEqual({ a: 0, b: 1 });
  });
  it('resizeNames keeps what was typed and names the new rooms', () => {
    expect(resizeNames(['Alpha', 'Beta'], 3, (i) => `Room ${String(i + 1)}`)).toEqual(['Alpha', 'Beta', 'Room 3']);
    expect(resizeNames(['Alpha', 'Beta', 'Gamma'], 2, () => 'x')).toEqual(['Alpha', 'Beta']);
  });
  it('clampRoomCount: 1 to the ceiling of the hub, never above 20', () => {
    expect(clampRoomCount(0)).toBe(1);
    expect(clampRoomCount(Number.NaN)).toBe(1);
    expect(clampRoomCount(25)).toBe(20);
    expect(clampRoomCount(9, 5)).toBe(5);
    expect(clampRoomCount(3.9)).toBe(3);
  });
  it('setupProblems: names 1..40 code points, 0..240 whole minutes, 1..max rooms', () => {
    expect(setupProblems(['A', 'B'], 30, 20)).toEqual([]);
    expect(setupProblems(['A', '  '], 30, 20)).toEqual(['names']);
    expect(setupProblems(['x'.repeat(41)], 30, 20)).toEqual(['names']);
    expect(setupProblems(['x'.repeat(40)], 0, 20)).toEqual([]);
    expect(setupProblems(['😀'.repeat(40)], 5, 20)).toEqual([]); // 40 code points, 80 code units
    expect(setupProblems(['A'], 241, 20)).toEqual(['duration']);
    expect(setupProblems(['A'], -1, 20)).toEqual(['duration']);
    expect(setupProblems(['A'], 1.5, 20)).toEqual(['duration']);
    expect(setupProblems(['A'], Number.NaN, 20)).toEqual(['duration']);
    expect(setupProblems([], 5, 20)).toEqual(['rooms']);
    expect(setupProblems(['A', 'B', 'C'], 5, 2)).toEqual(['rooms']);
    expect(codePoints('a😀')).toBe(2);
  });
});
