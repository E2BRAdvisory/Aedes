import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'breakout.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('breakout styles: brand rules', () => {
  it('tokens only: no raw colour, no Ocra (the TURN relay), no shadow, in the stylesheet or the components', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn|box-shadow/);
    for (const f of readdirSync(here).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.') && n !== 'testing.ts')) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(|style=\{/);
    }
  });

  it('the running session is Verde Ossidiana, the last minute Terracotta, the time is in the mono font', () => {
    expect(body('.ae-bo-banner')).toContain('var(--accent-primary)');
    expect(body(".ae-bo-banner[data-ending='true']")).toContain('var(--accent-danger)');
    expect(body('.ae-bo-banner__time')).toContain('var(--font-mono)');
    expect(body('.ae-bo-summary__time')).toContain('var(--font-mono)');
    expect(body(".ae-bo-summary__time[data-ending='true']")).toContain('var(--accent-danger)');
  });

  it('the controls have the shared focus ring, and long names wrap instead of pushing the layout', () => {
    expect(body('.ae-bo-input:focus-visible')).toContain('var(--ae-focus-width)');
    expect(body('.ae-bo-room__name')).toContain('overflow-wrap: anywhere');
    expect(body('.ae-bo-note__text')).toContain('overflow-wrap: anywhere');
    expect(body('.ae-bo-assign__name,\n.ae-bo-member__name')).toContain('overflow-wrap: anywhere');
  });

  it('surfaces and hairlines, not weight: the rooms are a surface with a 1px border', () => {
    expect(body('.ae-bo-room')).toContain('var(--bg-surface)');
    expect(body('.ae-bo-room')).toContain('1px solid');
  });
});
