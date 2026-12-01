import { describe, expect, it } from 'vitest';

import { A4_LONG, A4_SHORT, encodeImagePdf, pageSizeOf } from './pdf';

/** A stand-in JPEG: the right markers and arbitrary bytes between them (the encoder never decodes it). */
const fakeJpeg = (n = 300): Uint8Array => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[n - 2] = 0xff;
  b[n - 1] = 0xd9;
  return b;
};

const text = (b: Uint8Array): string => Array.from(b, (c) => String.fromCharCode(c)).join('');

describe('pageSizeOf: the picture fitted to A4', () => {
  it('a wide picture gets a landscape page, a tall one a portrait page, a square one the short side', () => {
    expect(pageSizeOf(1920, 1080)).toEqual({ width: A4_LONG, height: 473.63 });
    expect(pageSizeOf(1080, 1920)).toEqual({ width: 473.63, height: A4_LONG });
    expect(pageSizeOf(1000, 1000)).toEqual({ width: A4_SHORT, height: A4_SHORT });
  });

  it('never exceeds A4 and keeps the aspect ratio, however small or large the picture', () => {
    for (const [w, h] of [[16, 9], [8000, 3000], [3000, 8000], [1, 1], [65535, 65535]] as const) {
      const p = pageSizeOf(w, h);
      expect(p.width).toBeLessThanOrEqual(w >= h ? A4_LONG : A4_SHORT);
      expect(p.height).toBeLessThanOrEqual(w >= h ? A4_SHORT : A4_LONG);
      expect(p.width / p.height).toBeCloseTo(w / h, 1);
    }
  });
});

describe('encodeImagePdf: the structure of the file', () => {
  const jpeg = fakeJpeg();
  const pdf = encodeImagePdf({ jpeg, width: 1920, height: 1080 });
  const s = text(pdf);

  it('starts with the header and ends with %%EOF', () => {
    expect(s.startsWith('%PDF-1.4\n')).toBe(true);
    expect(s.endsWith('\n%%EOF\n')).toBe(true);
  });

  it('startxref points at the xref table, and every entry points at its object', () => {
    const start = Number(/startxref\n(\d+)\n/.exec(s)?.[1]);
    expect(s.slice(start, start + 4)).toBe('xref');
    const entries = [...s.slice(start).matchAll(/^(\d{10}) (\d{5}) ([nf]) \n/gm)];
    expect(entries).toHaveLength(7);
    expect(entries[0]?.[0]).toBe('0000000000 65535 f \n');
    for (let n = 1; n <= 6; n++) {
      const off = Number(entries[n]?.[1]);
      expect(s.slice(off, off + `${String(n)} 0 obj`.length)).toBe(`${String(n)} 0 obj`);
    }
    // every entry is exactly 20 bytes, as the specification requires
    for (const e of entries) expect(e[0]).toHaveLength(20);
    expect(s).toContain('/Size 7');
  });

  it('the image stream is the JPEG byte for byte, and its /Length says so', () => {
    const at = s.indexOf('/Subtype /Image');
    const dictStart = s.lastIndexOf('4 0 obj', at);
    const len = Number(/\/Length (\d+)/.exec(s.slice(dictStart, at + 200))?.[1]);
    expect(len).toBe(jpeg.length);
    const streamAt = s.indexOf('stream\n', at) + 'stream\n'.length;
    expect(Array.from(pdf.slice(streamAt, streamAt + jpeg.length))).toEqual(Array.from(jpeg));
    expect(text(pdf.slice(streamAt + jpeg.length, streamAt + jpeg.length + 14))).toBe('\nendstream\nend');
    expect(s).toContain('/Filter /DCTDecode');
    expect(s).toContain('/Width 1920 /Height 1080');
    expect(s).toContain('/ColorSpace /DeviceRGB');
  });

  it('the page is A4-fitted and the content stream paints the picture over all of it, with the right /Length', () => {
    expect(s).toContain('/MediaBox [0 0 842 473.63]');
    expect(s).toContain('q 842 0 0 473.63 0 0 cm /Im0 Do Q');
    const content = 'q 842 0 0 473.63 0 0 cm /Im0 Do Q';
    expect(s).toContain(`<< /Length ${String(content.length)} >>`);
  });

  it('is deterministic, and a grey JPEG is declared as DeviceGray', () => {
    expect(Array.from(encodeImagePdf({ jpeg, width: 1920, height: 1080 }))).toEqual(Array.from(pdf));
    expect(text(encodeImagePdf({ jpeg, width: 10, height: 10, colorSpace: 'DeviceGray' }))).toContain('/ColorSpace /DeviceGray');
  });

  it('refuses what is not a JPEG or has no size (the export reports a failure instead of writing a broken file)', () => {
    expect(() => encodeImagePdf({ jpeg: Uint8Array.of(1, 2, 3, 4, 5, 6), width: 10, height: 10 })).toThrow(TypeError);
    expect(() => encodeImagePdf({ jpeg: new Uint8Array(0), width: 10, height: 10 })).toThrow(TypeError);
    const noEnd = fakeJpeg();
    noEnd[noEnd.length - 1] = 0;
    expect(() => encodeImagePdf({ jpeg: noEnd, width: 10, height: 10 })).toThrow(TypeError);
    for (const [w, h] of [[0, 10], [10, 0], [-1, 5], [1.5, 2], [70000, 10], [Number.NaN, 4]] as const) {
      expect(() => encodeImagePdf({ jpeg, width: w, height: h })).toThrow(TypeError);
    }
  });
});
