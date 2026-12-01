import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const css = readFileSync(join(here, 'polls.css'), 'utf8');

function rules(source: string): { selector: string; body: string }[] {
  return [...source.replace(/@import[^;]*;/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] ?? '' }));
}
const body = (selector: string): string => rules(css).find((r) => r.selector === selector)?.body ?? '';

describe('polls styles: brand rules', () => {
  it('tokens only: no raw colour, no Ocra (the TURN relay), no shadow, in the stylesheet or the components', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|accent-warn|box-shadow/);
    for (const f of readdirSync(here).filter((n) => n.endsWith('.tsx') && !n.includes('.test.'))) {
      expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/accent-warn|#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('the card is a surface with a hairline; figures are in the mono font', () => {
    expect(body('.ae-poll')).toContain('var(--bg-surface)');
    expect(body('.ae-poll')).toContain('1px solid');
    expect(body('.ae-poll__figures')).toContain('var(--font-mono)');
    expect(body('.ae-poll__total')).toContain('var(--font-mono)');
  });

  it('Verde Ossidiana marks what is active (my vote, an open poll); Terracotta is only for errors', () => {
    expect(body(".ae-poll__option[data-mine='true'] .ae-poll__fill,\n.ae-poll__option[data-leading='true'] .ae-poll__fill")).toContain('var(--accent-primary)');
    expect(body(".ae-poll__status[data-open='true']")).toContain('border-color: var(--accent-primary)');
    expect(body(".ae-poll__status[data-open='true']")).not.toMatch(/(^|[^-])color: var\(--accent-primary\)/); // small text in Verde fails 4.5:1 on the light surface
    const danger = rules(css).filter((r) => r.body.includes('accent-danger')).map((r) => r.selector);
    expect(danger).toEqual([".ae-poll-form__input[aria-invalid='true']", ".ae-poll-form__hint[data-kind='invalid']", '.ae-poll-form__error']);
  });

  it('informational text uses --text-secondary: --text-muted does not reach 4.5:1 on the surface in either theme', () => {
    expect(css).not.toContain('--text-muted');
  });

  it('the bar width comes from a custom property set by the component, and the focus rings are the shared ones', () => {
    expect(body('.ae-poll__fill')).toContain('var(--ae-poll-share');
    expect(body('.ae-poll__radio:focus-visible')).toContain('var(--ae-focus-width)');
    expect(body('.ae-poll-form__input:focus-visible')).toContain('var(--ae-focus-width)');
  });
});
