import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'lobby.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('lobby styles: brand rules', () => {
  it('tokens only: no raw colour, no Ocra (the TURN relay), no Terracotta (nothing here is an error), no shadow, in the stylesheet or the components', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn|accent-danger|box-shadow/);
    for (const f of readdirSync(here).filter((n) => n.endsWith('.tsx') && !n.includes('.test.'))) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(|style=\{/);
    }
  });

  it('the slug, the timers and the counters are in the mono font; the rows are surfaces with a hairline', () => {
    expect(body('.ae-lobby-wait__slug')).toContain('var(--font-mono)');
    expect(body('.ae-lobby-wait__facts dd')).toContain('var(--font-mono)');
    expect(body('.ae-lobby__time')).toContain('var(--font-mono)');
    expect(body('.ae-lobby-button__badge')).toContain('var(--font-mono)');
    expect(body('.ae-lobby__row')).toContain('var(--bg-surface)');
    expect(body('.ae-lobby__row')).toContain('1px solid');
  });

  it('a waiter is "active" (Verde Ossidiana) and the count is also written as text: the colour is never the only signal', () => {
    expect(body(".ae-lobby-button[data-waiting='true']")).toContain('var(--accent-primary)');
    expect(body('.ae-lobby-button__badge')).toContain('var(--accent-primary-bg)');
  });

  it('logical properties only, so that right-to-left mirrors by itself', () => {
    expect(css).not.toMatch(/(?:^|[;{\s])(?:margin|padding|border)-(?:left|right)\s*:|(?:^|[;{\s])(?:left|right)\s*:/m);
  });
});
