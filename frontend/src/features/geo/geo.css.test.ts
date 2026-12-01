import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'geo.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('geolocation styles: brand rules', () => {
  it('tokens only: no raw colour, no Ocra (the TURN relay), in the stylesheet or the components', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn/);
    for (const f of readdirSync(here).filter((n) => n.endsWith('.tsx') && !n.includes('.test.'))) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(|style=\{/);
    }
  });

  it('the coordinates are in the mono font; the card is a surface with a hairline, not a shadow; only a card that could not be read is Terracotta', () => {
    expect(body('.ae-geo-card__coords')).toContain('var(--font-mono)');
    expect(body('.ae-geo-card')).toContain('var(--bg-surface)');
    expect(body('.ae-geo-card')).toContain('1px solid');
    expect(css).not.toMatch(/box-shadow/);
    expect(body(".ae-geo-card[data-status='unreadable']")).toContain('var(--accent-danger)');
    expect(css.match(/accent-danger/g)).toHaveLength(1);
  });

  it('the cards sit above the board (z-index 2), in the TOP corner: the bottom edge is the caption box (same layer), which they must not cover; the focus ring of the link is the shared one', () => {
    expect(body('.ae-geo-cards')).toMatch(/z-index:\s*3/);
    expect(body('.ae-geo-cards')).toContain('inset-block-start');
    expect(body('.ae-geo-cards')).not.toContain('inset-block-end');
    expect(body('.ae-geo-card__link:focus-visible')).toContain('var(--ae-focus-width)');
  });
});
