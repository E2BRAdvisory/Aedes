// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ROOM_BACKGROUND_PRESETS, presetUrl } from './roomBackground';
import { detectImageType, readImageSize } from './vbg/imageStore';

const DIR = path.join(fileURLToPath(new URL('../../../', import.meta.url)), 'public', 'images', 'room-background');

describe('room background preset files', () => {
  it('are exactly the six presets of the code, and nothing else', () => {
    expect(readdirSync(DIR).sort()).toEqual([...ROOM_BACKGROUND_PRESETS].map((n) => `${n}.webp`).sort());
  });

  it.each([...ROOM_BACKGROUND_PRESETS])('%s is a 1920x1080 WebP that stays small', (name) => {
    const file = path.join(DIR, `${name}.webp`);
    const bytes = new Uint8Array(readFileSync(file));
    expect(detectImageType(bytes)).toBe('webp');
    expect(readImageSize(bytes, 'webp')).toEqual({ width: 1920, height: 1080 });
    expect(statSync(file).size).toBeLessThan(200 * 1024);
    expect(presetUrl(name)).toBe(`/images/room-background/${name}.webp`);
  });
});
