import type { CaptionLine } from '../../store/collabStore';

/** The caption box shows this many lines when it is not maximised. */
export const COMPACT_LINES = 4;

/** A name from another participant, flattened to one line so it cannot start a new line of the transcript. */
const oneLine = (s: string): string => s.replace(/[\p{C}\s]+/gu, ' ').trim();

/**
 * The saved transcript: the FINAL lines only, in arrival order, one per line as `Name: text`. No per-line time: the `at` of a
 * line is the sender's clock, which can be minutes off, so the file would claim more than it knows; the header carries the date.
 * `nameOf` gives the author's display name (the peer's current name, else the one kept with the line).
 */
export function transcriptOf(lines: readonly CaptionLine[], nameOf: (line: CaptionLine) => string, header: string): string {
  const body = lines
    .filter((l) => l.final)
    .map((l) => `${oneLine(nameOf(l))}: ${l.text.replace(/\s*[\r\n]+\s*/g, ' ').trim()}`);
  return [header, '', ...body, ''].join('\n');
}

/** `captions-<room>-<yyyymmdd-hhmm>.txt` with the room reduced to characters that are safe in a file name on every system. */
export function captionFileName(roomId: string | null, now: Date): string {
  const room = (roomId ?? 'room').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'room';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `captions-${room}-${String(now.getFullYear())}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.txt`;
}
