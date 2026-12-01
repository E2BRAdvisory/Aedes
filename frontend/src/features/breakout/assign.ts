import { BreakoutAssignmentsMax, BreakoutDurationMaxMinutes, BreakoutRoomNameMaxLen, BreakoutRoomsMax } from '../../core/signaling/protocol.gen';

/** Length in Unicode code points (the unit of the limits of the protocol). */
export const codePoints = (s: string): number => Array.from(s).length;

export const clampRoomCount = (n: number, max: number = BreakoutRoomsMax): number => (Number.isFinite(n) ? Math.min(Math.max(1, Math.trunc(n)), Math.min(max, BreakoutRoomsMax)) : 1);

/** Names of `count` rooms: what the user typed is kept, new rooms get `fallback(index)`. */
export function resizeNames(names: readonly string[], count: number, fallback: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, i) => names[i] ?? fallback(i));
}

/**
 * Spreads `ids` over `rooms` rooms at random and evenly (the sizes differ by one at most): Fisher-Yates, then round-robin. At most
 * `BreakoutAssignmentsMax` peers are assigned (the hub refuses more); the others stay in the main room.
 */
export function shuffleAssignments(ids: readonly string[], rooms: number, random: () => number = Math.random): Record<string, number> {
  const order = ids.slice();
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(random() * (i + 1)));
    const a = order[i];
    const b = order[j];
    if (a !== undefined && b !== undefined) {
      order[i] = b;
      order[j] = a;
    }
  }
  const out: Record<string, number> = {};
  for (const [i, id] of order.slice(0, BreakoutAssignmentsMax).entries()) out[id] = i % Math.max(1, rooms);
  return out;
}

/** The assignments that still point at an existing room (a smaller room count drops the rest) and fit the limit of the hub. */
export function pruneAssignments(assignments: Readonly<Record<string, number>>, rooms: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, index] of Object.entries(assignments)) {
    if (index >= 0 && index < rooms && Object.keys(out).length < BreakoutAssignmentsMax) out[id] = index;
  }
  return out;
}

export type SetupProblem = 'names' | 'duration' | 'rooms';

/** What is wrong with a setup, if anything (limits of 02 section 5.16: 1..20 rooms, names 1..40, 0..240 minutes). */
export function setupProblems(names: readonly string[], durationMin: number, maxRooms: number): SetupProblem[] {
  const out: SetupProblem[] = [];
  if (names.length < 1 || names.length > Math.min(maxRooms, BreakoutRoomsMax)) out.push('rooms');
  if (names.some((n) => n.trim() === '' || codePoints(n.trim()) > BreakoutRoomNameMaxLen)) out.push('names');
  if (!Number.isInteger(durationMin) || durationMin < 0 || durationMin > BreakoutDurationMaxMinutes) out.push('duration');
  return out;
}
