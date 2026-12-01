// P5-T22: the Video tab.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsStore } from '../../store/settingsStore';
import { VideoSettings } from './Video';
import { installSettingsCommands, loadEnglish, resetSettingsState, type MockedSettingsCommands } from './testing';

let cmd: MockedSettingsCommands;
beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
  cmd = installSettingsCommands();
});
afterEach(() => {
  cleanup();
  resetSettingsState();
});

describe('VideoSettings', () => {
  it('shows the saved quality, the nearest frame-rate step, the fit and the mirror', () => {
    settingsStore.getState().set('videoQuality', 'fhd');
    settingsStore.getState().set('videoFps', 24); // not a step of the capture engine
    settingsStore.getState().set('videoObjectFit', 'contain');
    settingsStore.getState().set('mirrorSelfVideo', false);
    render(<VideoSettings />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Resolution' }).value).toBe('fhd');
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Frame rate' }).value).toBe('30');
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Video fit' }).value).toBe('contain');
    expect(screen.getByRole('switch', { name: 'Mirror my video' }).getAttribute('aria-checked')).toBe('false');
  });

  it('a new resolution is saved and applied to the live camera together with the rate', async () => {
    const user = userEvent.setup();
    render(<VideoSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Resolution' }), 'uhd');
    expect(settingsStore.getState().videoQuality).toBe('uhd');
    expect(cmd.setVideoQuality).toHaveBeenCalledTimes(1);
    expect(cmd.setVideoQuality).toHaveBeenCalledWith('uhd', 30);
  });

  it('a new frame rate is saved and applied with the resolution that is set', async () => {
    settingsStore.getState().set('videoQuality', 'vga');
    const user = userEvent.setup();
    render(<VideoSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Frame rate' }), '15');
    expect(settingsStore.getState().videoFps).toBe(15);
    expect(cmd.setVideoQuality).toHaveBeenCalledWith('vga', 15);
  });

  it('lists the five resolutions and the four frame rates of the capture engine', () => {
    render(<VideoSettings />);
    const options = (name: string): string[] => Array.from(screen.getByRole<HTMLSelectElement>('combobox', { name }).options).map((o) => o.value);
    expect(options('Resolution')).toEqual(['qvga', 'vga', 'hd', 'fhd', 'uhd']);
    expect(options('Frame rate')).toEqual(['60', '30', '15', '5']);
  });

  it('the fit and the mirror are settings of the tiles: saved, and no camera command', async () => {
    const user = userEvent.setup();
    render(<VideoSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Video fit' }), 'fill');
    await user.click(screen.getByRole('switch', { name: 'Mirror my video' }));
    expect(settingsStore.getState().videoObjectFit).toBe('fill');
    expect(settingsStore.getState().mirrorSelfVideo).toBe(false);
    expect(cmd.setVideoQuality).not.toHaveBeenCalled();
  });

  it('carries the background effect of the video effects', () => {
    render(<VideoSettings />);
    expect(screen.getByRole('region', { name: 'Virtual background' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Blur background' })).toBeTruthy();
  });
});
