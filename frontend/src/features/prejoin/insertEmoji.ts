import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';

export interface EmojiInsertion {
  value: string;
  /** UTF-16 index just after the inserted emoji (where the caret goes). */
  caret: number;
}

/**
 * Puts `emoji` into `value` in place of the selection (`start`..`end`, UTF-16 indexes as the input reports them; out of range or reversed values are
 * clamped). The name limit counts code points, as the server does; `null` when the result would not fit.
 */
export function insertEmoji(value: string, emoji: string, start: number, end: number): EmojiInsertion | null {
  const a = Math.min(Math.max(0, Math.min(start, end)), value.length);
  const b = Math.min(Math.max(0, Math.max(start, end)), value.length);
  const next = value.slice(0, a) + emoji + value.slice(b);
  if (Array.from(next).length > DisplayNameMaxLen) return null;
  return { value: next, caret: a + emoji.length };
}
