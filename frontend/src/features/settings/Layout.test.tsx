// P5-T22: the Layout tab.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsStore, type Settings } from '../../store/settingsStore';
import { LayoutSettings } from './Layout';
import { loadEnglish, resetSettingsState } from './testing';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
});
afterEach(() => {
  cleanup();
  resetSettingsState();
});

describe('LayoutSettings', () => {
  it.each<[string, keyof Settings, string]>([
    ['Participant view', 'participantView', 'speaker'],
    ['Tile shape', 'aspectRatio', '4:3'],
    ['Pinned tile strip', 'pinPosition', 'bottom'],
    ['Screen and camera', 'screenCameraLayout', 'stack'],
    ['Dock position', 'barPosition', 'top'],
  ])('%s is a select of the persisted setting %s', async (label, key, value) => {
    const user = userEvent.setup();
    render(<LayoutSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: label }), value);
    expect(settingsStore.getState()[key]).toBe(value);
    const stored = JSON.parse(localStorage.getItem('aedes:settings:v1') ?? '{}') as { settings?: Record<string, unknown> };
    expect(stored.settings?.[key]).toBe(value); // and it survives a reload
  });

  it('shows what is saved, not the defaults', () => {
    settingsStore.getState().set('participantView', 'sidebar');
    settingsStore.getState().set('pinPosition', 'right');
    render(<LayoutSettings />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Participant view' }).value).toBe('sidebar');
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Pinned tile strip' }).value).toBe('right');
  });

  it('every select offers exactly the values the store accepts', () => {
    render(<LayoutSettings />);
    const offered = (name: string): string[] => Array.from(screen.getByRole<HTMLSelectElement>('combobox', { name }).options).map((o) => o.value);
    expect(offered('Participant view')).toEqual(['auto', 'grid', 'speaker', 'sidebar']);
    expect(offered('Tile shape')).toEqual(['16:9', '4:3', '1:1', '9:16']);
    expect(offered('Pinned tile strip')).toEqual(['left', 'right', 'top', 'bottom']);
    expect(offered('Screen and camera')).toEqual(['overlay', 'side', 'stack']);
    expect(offered('Dock position')).toEqual(['bottom', 'top']);
  });

  it('keeping the buttons visible is a switch', async () => {
    const user = userEvent.setup();
    render(<LayoutSettings />);
    const sw = screen.getByRole('switch', { name: 'Keep the buttons visible' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await user.click(sw);
    expect(settingsStore.getState().keepButtonsVisible).toBe(true);
    expect(screen.getByRole('switch', { name: 'Keep the buttons visible' }).getAttribute('aria-checked')).toBe('true');
  });
});
