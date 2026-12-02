import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';

import { QR_FALLBACK_COLORS, qrColors, qrScale, qrToRgba } from './qrDraw';
import { buildQrMatrix, QR_TEXT_MAX } from './qrMatrix';

async function roundtrip(text: string): Promise<string | undefined> {
  const result = await buildQrMatrix(text);
  if (!result.ok) throw new Error(result.reason);
  const { width, data } = qrToRgba(result.matrix, qrScale(result.matrix.length, 320), QR_FALLBACK_COLORS);
  return jsQR(data, width, width)?.data;
}

describe('QR matrix and drawing (generated locally, read back with an independent decoder)', () => {
  it('a room link survives the round trip', async () => {
    const link = 'https://aedes.example.org/join/standup-42';
    expect(await roundtrip(link)).toBe(link);
  });

  it('a room link WITH the key fragment survives the round trip (the key is in the pixels, nowhere else)', async () => {
    const link = 'https://aedes.example.org/join/standup-42#clavis=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
    expect(await roundtrip(link)).toBe(link);
  });

  it('refuses what cannot be a link: too long, or not ASCII', async () => {
    expect(await buildQrMatrix('https://a.test/' + 'x'.repeat(QR_TEXT_MAX))).toEqual({ ok: false, reason: 'too_long' });
    expect(await buildQrMatrix('https://a.test/\xe8')).toEqual({ ok: false, reason: 'unsupported' });
    expect(await buildQrMatrix('')).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('draws dark modules on a light ground with a 4 module quiet zone at a whole scale', async () => {
    const result = await buildQrMatrix('https://a.test/join/x');
    if (!result.ok) throw new Error('matrix');
    const scale = qrScale(result.matrix.length, 320);
    expect(scale).toBeGreaterThanOrEqual(3);
    const { width, data } = qrToRgba(result.matrix, scale, QR_FALLBACK_COLORS);
    expect(width).toBe((result.matrix.length + 8) * scale);
    expect([data[0], data[1], data[2], data[3]]).toEqual([255, 255, 255, 255]); // corner of the quiet zone
    const finder = (4 * scale * width + 4 * scale) * 4; // first module of the symbol: the top-left finder is dark
    expect([data[finder], data[finder + 1], data[finder + 2]]).toEqual([0, 0, 0]);
  });

  describe('colours from the theme tokens', () => {
    const el = (vars: Record<string, string>): HTMLElement => {
      const node = document.createElement('div');
      for (const [k, v] of Object.entries(vars)) node.style.setProperty(k, v);
      document.body.append(node);
      return node;
    };

    it('the darker token draws the modules, whichever theme says which is which', () => {
      const dark = el({ '--bg-canvas': '#121417', '--text-primary': '#F2EFE9' });
      expect(qrColors(dark)).toEqual({ dark: [0x12, 0x14, 0x17], light: [0xf2, 0xef, 0xe9] });
      const light = el({ '--bg-canvas': '#F2EFE9', '--text-primary': '#121417' });
      expect(qrColors(light)).toEqual({ dark: [0x12, 0x14, 0x17], light: [0xf2, 0xef, 0xe9] });
    });

    it('unreadable, unusual or low-contrast tokens fall back to black on white', () => {
      expect(qrColors(null)).toEqual(QR_FALLBACK_COLORS);
      expect(qrColors(el({}))).toEqual(QR_FALLBACK_COLORS);
      expect(qrColors(el({ '--bg-canvas': 'hotpink', '--text-primary': '#121417' }))).toEqual(QR_FALLBACK_COLORS);
      expect(qrColors(el({ '--bg-canvas': '#777777', '--text-primary': '#888888' }))).toEqual(QR_FALLBACK_COLORS);
    });
  });
});
