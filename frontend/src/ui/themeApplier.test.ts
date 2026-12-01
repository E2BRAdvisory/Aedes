import { describe, expect, it } from 'vitest';

import { createThemeApplier } from './themeTokens';

describe('createThemeApplier', () => {
  it('sets the base and the overrides, and removes the previous ones on the next call', () => {
    const root = document.createElement('html');
    const applier = createThemeApplier(root);
    applier.apply('light', { '--bg-canvas': '#f5f5f5', '--accent-primary': '#2a6f5f' });
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('#f5f5f5');
    applier.apply('dark', { '--accent-primary': '#4fb39a' });
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('');
    expect(root.style.getPropertyValue('--accent-primary')).toBe('#4fb39a');
  });

  it('refuses an override that is not valid even when a caller passes it (defence in depth)', () => {
    const root = document.createElement('html');
    const applier = createThemeApplier(root);
    applier.apply('dark', { '--accent-primary': 'url(https://x.example/a)' });
    expect(root.style.getPropertyValue('--accent-primary')).toBe('');
  });

  it('clear() removes every override and goes back to the dark default', () => {
    const root = document.createElement('html');
    const applier = createThemeApplier(root);
    applier.apply('light', { '--bg-canvas': '#f5f5f5' });
    applier.clear();
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.getAttribute('style') ?? '').not.toContain('--bg-canvas');
  });
});
