/**
 * Layout of a text annotation: where its lines fall for a box of the given width, and where it is (rotation included). The same function
 * serves the renderer, the hit tests (select, eraser), the bounds of a selection and the editor, so what is drawn is what is hit.
 *
 * The font size of the protocol (12..32) is in pixels of a picture `REF_WIDTH` wide; it scales with the content rectangle so that a
 * text keeps its proportion to the picture on every size of the tile.
 */
import type { Pt, Rect } from '../../../app/services';
import type { TextBody } from '../../../core/signaling/protocol.gen';

export const REF_WIDTH = 1280;
export const LINE_HEIGHT = 1.25;
/** Inner margin of the box, in em. */
export const PADDING_EM = 0.4;
export const MIN_FONT_PX = 8;
export const FONT_FAMILY = "Inter, system-ui, sans-serif";

export type Measure = (text: string, font: string) => number;

export interface TextLayout {
  /** Top-left corner of the (unrotated) box and its size, in pixels of the container. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
  readonly fontPx: number;
  readonly lineHeight: number;
  readonly padding: number;
  readonly font: string;
  /** Rotation about the centre of the box, radians. */
  readonly angle: number;
}

export const fontOf = (body: Pick<TextBody, 'bold' | 'italic'>, px: number): string => `${body.italic ? 'italic ' : ''}${body.bold ? '700' : '400'} ${String(px)}px ${FONT_FAMILY}`;

/** At most this many lines are laid out and drawn (a text may have 1000 line breaks); the rest is cut. */
export const LINES_MAX = 100;

/** Largest `n` in `1..len` such that `measure(text.slice(0, n)) <= max` (at least 1: a character wider than the line still gets a line). */
function fitPrefix(text: string, max: number, font: string, measure: Measure): number {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1; // the upper middle: the loop ends on the largest fitting prefix
    if (measure(text.slice(0, mid), font) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Breaks `text` into lines no wider than `max`: paragraphs by newline, words by spaces, a word wider than a line by characters.
 * Cost: one measure per word plus a binary search (log n measures) per line that a long word forces, so a 1000 character word
 * costs a few hundred measures, not tens of thousands. At most `LINES_MAX` lines come out.
 */
export function wrapText(text: string, max: number, font: string, measure: Measure): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      if (out.length >= LINES_MAX) return out;
      const candidate = line === '' ? word : `${line} ${word}`;
      if (line === '' ? measure(word, font) <= max : measure(candidate, font) <= max) {
        line = candidate;
        continue;
      }
      if (line !== '') out.push(line);
      line = '';
      let rest = word;
      while (rest.length > 1 && out.length < LINES_MAX && measure(rest, font) > max) {
        const n = fitPrefix(rest, max, font, measure);
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    if (out.length >= LINES_MAX) return out;
    out.push(line);
  }
  return out;
}

/** Lines per (measure function, font, width, text): the layout is asked for at every paint and every pointer move. */
const LINE_CACHE = new WeakMap<Measure, Map<string, readonly string[]>>();
const LINE_CACHE_MAX = 512;

/** `wrapText` remembered. The key holds the text itself, so a text that changes is a new entry; the oldest entries go first. */
export function wrapTextCached(text: string, max: number, font: string, measure: Measure): readonly string[] {
  let cache = LINE_CACHE.get(measure);
  if (cache === undefined) {
    cache = new Map();
    LINE_CACHE.set(measure, cache);
  }
  const key = `${font}\u0000${String(Math.round(max * 100))}\u0000${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const lines = wrapText(text, max, font, measure);
  cache.set(key, lines);
  if (cache.size > LINE_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) cache.delete(oldest.value);
  }
  return lines;
}

export function layoutText(body: TextBody, rect: Rect, measure: Measure): TextLayout {
  const fontPx = Math.max(MIN_FONT_PX, (body.fontSize * rect.width) / REF_WIDTH);
  const font = fontOf(body, fontPx);
  const padding = fontPx * PADDING_EM;
  const width = body.boxWidth * rect.width;
  const lines = wrapTextCached(body.text, Math.max(fontPx, width - 2 * padding), font, measure);
  const lineHeight = fontPx * LINE_HEIGHT;
  return {
    x: rect.x + body.x * rect.width,
    y: rect.y + body.y * rect.height,
    width,
    height: lines.length * lineHeight + 2 * padding,
    lines,
    fontPx,
    lineHeight,
    padding,
    font,
    angle: (body.rotation * Math.PI) / 180,
  };
}

/** The point `p` (pixels of the container) in the unrotated frame of the box. */
function unrotate(l: TextLayout, p: Pt): Pt {
  const cx = l.x + l.width / 2;
  const cy = l.y + l.height / 2;
  const c = Math.cos(-l.angle);
  const s = Math.sin(-l.angle);
  const dx = p.x - cx;
  const dy = p.y - cy;
  return { x: cx + dx * c - dy * s, y: cy + dx * s + dy * c };
}

/** Is the point (pixels of the container) on the box, rotation included? */
export function hitText(l: TextLayout, p: Pt, slop = 0): boolean {
  const q = unrotate(l, p);
  return q.x >= l.x - slop && q.x <= l.x + l.width + slop && q.y >= l.y - slop && q.y <= l.y + l.height + slop;
}

/** The four corners of the rotated box, pixels of the container. */
export function cornersOf(l: TextLayout): Pt[] {
  const cx = l.x + l.width / 2;
  const cy = l.y + l.height / 2;
  const c = Math.cos(l.angle);
  const s = Math.sin(l.angle);
  return [
    [l.x, l.y],
    [l.x + l.width, l.y],
    [l.x + l.width, l.y + l.height],
    [l.x, l.y + l.height],
  ].map(([x, y]) => ({ x: cx + ((x ?? 0) - cx) * c - ((y ?? 0) - cy) * s, y: cy + ((x ?? 0) - cx) * s + ((y ?? 0) - cy) * c }));
}
