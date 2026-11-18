import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'Limen.css'), 'utf8');

describe('Limen.css', () => {
  it('uses the semantic tokens: terracotta for the interception state, terracotta (no fill) for a different key, green for verified', () => {
    expect(css).toMatch(/data-state='mismatch'\] \.ae-clavis__chip \{[^}]*var\(--accent-danger\)/);
    expect(css).toMatch(/data-state='different_key'\] \.ae-clavis__state \{[^}]*var\(--accent-danger\)/);
    expect(css).toMatch(/\.ae-clavis__state \{[^}]*var\(--accent-primary\)/);
    expect(css).toMatch(/\.ae-clavis__digits \{[^}]*var\(--font-mono\)/);
  });
  it('has no raw colour', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl/);
  });
});
