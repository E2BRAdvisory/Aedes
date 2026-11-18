import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CanvasLike } from './compositor';
import { findPreset, isAssetId, isCustomImageId, isPresetId, PRESET_COLORS, PRESET_SIZE, PRESETS, renderPreset } from './presets';

describe('presets', () => {
  it('only use colours that exist in tokens.css (dark theme)', () => {
    const css = readFileSync(path.resolve(import.meta.dirname, '../../../../public/tokens.css'), 'utf8').toLowerCase();
    for (const color of Object.values(PRESET_COLORS)) expect(css, color).toContain(color.toLowerCase());
  });

  it('have unique, well-formed ids', () => {
    const ids = PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(isPresetId(id)).toBe(true);
    expect(findPreset('preset:slate')?.kind).toBe('gradient');
    expect(findPreset('preset:nope')).toBeUndefined();
  });

  it('asset ids are never URLs or paths', () => {
    expect(isAssetId('preset:slate')).toBe(true);
    expect(isAssetId('custom:00000000-0000-4000-8000-000000000001')).toBe(true);
    for (const bad of ['https://x/y.png', '/vbg/x', 'data:image/png;base64,AAAA', 'preset:../x', 'preset:', 'custom:1', '', null, 3, 'javascript:alert(1)']) expect(isAssetId(bad)).toBe(false);
    expect(isCustomImageId('preset:slate')).toBe(false);
  });

  it('render with 2D calls only and return null for an unknown preset or a missing context', () => {
    const calls: string[] = [];
    const ctx = {
      fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1,
      createLinearGradient: () => ({ addColorStop: (o: number, c: string) => calls.push(`stop:${String(o)}:${c}`) }),
      fillRect: () => calls.push('fill'), beginPath: () => undefined, moveTo: () => undefined, lineTo: () => undefined, stroke: () => calls.push('stroke'),
    };
    const make = (w: number, h: number): CanvasLike => ({ width: w, height: h, getContext: () => ctx as never });
    expect(renderPreset('preset:obsidian', make)).not.toBeNull();
    expect(calls).toContain('stop:1:#389882');
    calls.length = 0;
    renderPreset('preset:lattice', make);
    expect(calls).toContain('stroke');
    expect(renderPreset('preset:unknown', make)).toBeNull();
    expect(renderPreset('preset:slate', (w, h) => ({ width: w, height: h, getContext: () => null }))).toBeNull();
    expect(PRESET_SIZE.width).toBe(1280);
  });
});
