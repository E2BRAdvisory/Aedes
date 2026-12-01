/** P5-T08 (review 1, finding 2): the layout of a text costs a bounded number of measures, and it is remembered. */
import { describe, expect, it } from 'vitest';

import type { ScreenView } from '../../../app/services';
import { annotationAt } from './hit';
import { drawAnnotations } from './render';
import { LINES_MAX, layoutText, wrapText, wrapTextCached } from './textLayout';
import { RECT, body, fakeApi, gestureCtx, recorder, text, viewOf } from './testing';

/** A measure that counts: calls and characters measured. */
function counting(perChar = 7) {
  const stats = { calls: 0, chars: 0 };
  const measure = (t: string): number => {
    stats.calls++;
    stats.chars += t.length;
    return t.length * perChar;
  };
  return { measure, stats };
}

/** The first, obviously correct, implementation: greedy, one character at a time. Reference for the equivalence test. */
function naive(textIn: string, max: number, measure: (t: string) => number): string[] {
  const out: string[] = [];
  for (const para of textIn.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const cand = line === '' ? word : `${line} ${word}`;
      if (measure(cand) <= max) {
        line = cand;
        continue;
      }
      if (line !== '') out.push(line);
      line = '';
      let rest = word;
      while (measure(rest) > max && rest.length > 1) {
        let n = rest.length - 1;
        while (n > 1 && measure(rest.slice(0, n)) > max) n--;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hostile = (n = 1000): string => 'x'.repeat(n);
const narrow = { x: 0, y: 0, width: 800, height: 450 };

describe('wrapText: same lines as before, a fraction of the measures', () => {
  it('property: it breaks exactly where the plain greedy algorithm does, on random texts, widths and fonts', () => {
    const r = rng(5);
    const alphabet = ['a', 'b', 'cc', ' ', ' ', '\n', 'wide', 'z'];
    for (let n = 0; n < 300; n++) {
      const t = Array.from({ length: Math.floor(r() * 60) }, () => alphabet[Math.floor(r() * alphabet.length)]).join('');
      const max = 20 + Math.floor(r() * 300);
      const m = counting(3 + Math.floor(r() * 9));
      expect(wrapText(t, max, 'f', m.measure), JSON.stringify({ t, max })).toEqual(naive(t, max, m.measure));
    }
  });

  it('one word of 1000 characters in the narrowest box: a few hundred measures, not thirty thousand', () => {
    const m = counting();
    const l = layoutText(body({ text: hostile(), boxWidth: 0.15, fontSize: 12 }), narrow, m.measure);
    expect(l.lines.length).toBeGreaterThan(40);
    expect(l.lines.join('')).toBe(hostile());
    expect(m.stats.calls).toBeLessThan(1000); // was 30 817
    expect(m.stats.chars).toBeLessThan(150_000); // was 10.7 million
  });

  it('the number of lines is capped; a text of a thousand line breaks is cut', () => {
    expect(wrapText('\n'.repeat(999), 100, 'f', counting().measure)).toHaveLength(LINES_MAX);
    expect(wrapText(hostile(), 14, 'f', counting().measure)).toHaveLength(LINES_MAX); // 2 characters a line
  });

  it('a character wider than the line still gets its own line (no endless loop)', () => {
    expect(wrapText('abc', 1, 'f', counting().measure)).toEqual(['a', 'b', 'c']);
  });
});

describe('the layout is remembered', () => {
  it('the same text, font, width and measure is wrapped once', () => {
    const m = counting();
    wrapTextCached(hostile(), 200, 'f', m.measure);
    const first = m.stats.calls;
    expect(first).toBeGreaterThan(0);
    wrapTextCached(hostile(), 200, 'f', m.measure);
    expect(m.stats.calls).toBe(first);
  });

  it('a text that changes, another width or another font is a new entry; another measure has its own cache', () => {
    const m = counting();
    wrapTextCached('aaa bbb', 100, 'f', m.measure);
    const base = m.stats.calls;
    wrapTextCached('aaa bbb c', 100, 'f', m.measure);
    expect(m.stats.calls).toBeGreaterThan(base);
    const afterText = m.stats.calls;
    wrapTextCached('aaa bbb', 50, 'f', m.measure);
    wrapTextCached('aaa bbb', 100, 'g', m.measure);
    expect(m.stats.calls).toBeGreaterThan(afterText);
    const other = counting(20);
    expect(wrapTextCached('aaa bbb', 100, 'f', other.measure)).not.toEqual(wrapTextCached('aaa bbb', 100, 'f', m.measure));
  });

  it('the cache is bounded: old entries go, so a stream of drafts does not grow the memory', () => {
    const m = counting();
    for (let i = 0; i < 2000; i++) wrapTextCached(`draft ${String(i)}`, 100, 'f', m.measure);
    const before = m.stats.calls;
    wrapTextCached('draft 1999', 100, 'f', m.measure); // recent: still there
    expect(m.stats.calls).toBe(before);
    wrapTextCached('draft 0', 100, 'f', m.measure); // the oldest is gone
    expect(m.stats.calls).toBeGreaterThan(before);
  });
});

describe('a room full of hostile texts', () => {
  const view = (n: number): ScreenView =>
    viewOf({ texts: Array.from({ length: n }, (_, i) => text(`t${String(i)}`, { seq: i + 1, body: body({ text: `${hostile()}${String(i)}`, boxWidth: 0.15, fontSize: 12, x: (i % 5) / 10, y: (i % 7) / 10 }) })) });

  it('painting 200 texts of 1000 characters measures once per text; the next paints cost nothing more', () => {
    const r = recorder();
    let calls = 0;
    const ctx = new Proxy(r.ctx, {
      get: (t, k, rcv) =>
        k === 'measureText'
          ? (s: string) => {
              calls++;
              return { width: s.length * 7 };
            }
          : (Reflect.get(t, k, rcv) as unknown),
    });
    const v = view(200);
    drawAnnotations(ctx, v, RECT, { theme: { accent: 'A' }, now: 0 });
    const first = calls;
    expect(first).toBeLessThan(200 * 1000); // a few hundred measures a text, not thirty thousand
    expect(first).toBeGreaterThan(0);
    drawAnnotations(ctx, v, RECT, { theme: { accent: 'A' }, now: 16 });
    drawAnnotations(ctx, v, RECT, { theme: { accent: 'A' }, now: 32 });
    expect(calls).toBe(first);
  });

  it('hit tests (a pointer move of the select tool or the eraser) reuse the layout: no new measures after the first move', () => {
    const m = counting();
    const { api } = fakeApi();
    const v = view(200);
    const ctx = gestureCtx(api, v, { measure: m.measure });
    annotationAt(ctx, { x: 0.99, y: 0.99 }); // hits nothing: every text is laid out once
    const first = m.stats.calls;
    expect(first).toBeLessThan(200 * 1000);
    for (let i = 0; i < 20; i++) annotationAt(ctx, { x: i / 20, y: 0.3 });
    expect(m.stats.calls).toBe(first);
  });
});
