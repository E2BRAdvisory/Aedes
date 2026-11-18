import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = import.meta.dirname;
const css = readFileSync(join(dir, 'Limen.css'), 'utf8');
const MARK = '/* ---- P4-T13';
const mine = css.slice(css.indexOf(MARK));

/** Rules (selector + body) of a stylesheet, flattened out of at-rules. */
function rules(source: string): { selector: string; body: string }[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}

describe('Limen R15: Ocra (--accent-warn) is only for the TURN relay', () => {
  it('the whole of Limen.css uses --accent-warn only in the relayed ICE rule', () => {
    expect(mine.length).toBeGreaterThan(0);
    const users = rules(css).filter((r) => r.body.includes('--accent-warn'));
    expect(users.map((r) => r.selector)).toEqual([".ae-ice[data-kind='relayed'] .ae-ice__chip"]);
  });

  it('no Limen source (ClavisFingerprint included) or other stylesheet names the Ocra token or a raw colour', () => {
    for (const f of readdirSync(dir).filter((n) => /\.(tsx|ts|css)$/.test(n) && !n.includes('.test.') && n !== 'Limen.css')) {
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('the signaling badge is neutral, failure is terracotta, direct is green, numbers are mono', () => {
    const find = (sel: string) => rules(mine).find((r) => r.selector === sel)?.body ?? '';
    expect(find('.ae-limen__signaling')).toContain('var(--text-secondary)');
    expect(find(".ae-ice[data-kind='failed'] .ae-ice__chip")).toContain('var(--accent-danger)');
    expect(find(".ae-ice[data-kind='direct'] .ae-ice__chip")).toContain('var(--accent-primary)');
    expect(find('.ae-ice__chip')).toContain('var(--text-secondary)');
    expect(find('.ae-ice__num')).toContain('var(--font-mono)');
    expect(find('.ae-limen__slug')).toContain('var(--font-mono)');
  });

  it('the header is 56px through the token, with a narrow-width container query and reduced motion', () => {
    expect(rules(mine).find((r) => r.selector === '.ae-limen')?.body).toContain('var(--header-height)');
    expect(mine).toMatch(/@container limen \(max-width: \d+px\)/);
    expect(mine).toContain('prefers-reduced-motion: reduce');
    expect(mine).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl/);
  });
});
