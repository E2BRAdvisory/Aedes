// P5-T22: the settings dialog and its tabs.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { roomStore } from '../../store/roomStore';
import { SettingsDialog } from './SettingsDialog';
import { openSettings, settingsTabStore } from './settingsTab';
import { featuresOf, installMediaCommands, loadEnglish, resetSettingsState, seedRoom } from './testing';
import { uiStore } from '../../store/uiStore';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
  installMediaCommands();
});
afterEach(() => {
  cleanup();
  resetSettingsState();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});

const noRecording = featuresOf({ recording: false });
const names = (): string[] => screen.getAllByRole('tab').map((tab) => tab.textContent);
const mount = (extra?: Parameters<typeof SettingsDialog>[0]['extraTabs'], onClose = vi.fn()) => {
  render(<SettingsDialog open onClose={onClose} {...(extra === undefined ? {} : { extraTabs: extra })} />);
  return onClose;
};

describe('SettingsDialog tabs', () => {
  it('a guest gets every tab except Room and the ones of features that are off', () => {
    seedRoom('guest', featuresOf({ recording: false }));
    mount();
    expect(names()).toEqual(['Video', 'Audio', 'Shared video', 'Profile', 'Shortcuts', 'Connectivity', 'Network', 'Layout', 'Languages', 'About']);
  });

  it('a presenter gets Room first, and Recording once the server has recording on', () => {
    seedRoom('presenter', featuresOf({ recording: true }));
    mount();
    expect(names().slice(0, 3)).toEqual(['Room', 'Recording', 'Video']);
  });

  it('the host counts as presenter level', () => {
    seedRoom('host', featuresOf({ recording: false }));
    mount();
    expect(names()[0]).toBe('Room');
    expect(names()).not.toContain('Recording');
  });

  it('does not offer the tabs the operator switched off with buttons.settings.* (video_share is the Shared video tab)', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { room: false, video_share: false, network: false, about: false } }) });
    seedRoom('host', featuresOf({ recording: true }));
    mount([{ id: 'styling', label: 'Styling', render: () => <p>Styling panel</p> }]);
    expect(names()).toEqual(['Recording', 'Video', 'Audio', 'Profile', 'Shortcuts', 'Connectivity', 'Layout', 'Styling', 'Languages']);
  });

  it('hides the shared-video tab when the server has the player off', () => {
    seedRoom('guest', featuresOf({ player: false }));
    mount();
    expect(names()).not.toContain('Shared video');
  });

  it('is a labelled dialog with one tab list and only the selected panel in the page', () => {
    seedRoom('guest');
    mount();
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    expect(screen.getAllByRole('tablist')).toHaveLength(1);
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByRole('tab', { name: 'Video', selected: true })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Keyboard shortcuts' })).toBeNull(); // not selected: not mounted
  });

  it('selecting a tab shows its panel, by click and by the arrow, Home and End keys', async () => {
    seedRoom('guest', noRecording);
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('tab', { name: 'Layout' }));
    expect(screen.getByRole('tab', { name: 'Layout', selected: true })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Participant view' })).toBeTruthy();
    screen.getByRole('tab', { name: 'Layout' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Languages', selected: true })).toBeTruthy();
    await user.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'About', selected: true })).toBeTruthy();
    await user.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'Video', selected: true })).toBeTruthy();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'About', selected: true })).toBeTruthy(); // wraps
  });

  it('openSettings(tab) opens the dialog panel on that tab', () => {
    seedRoom('guest');
    render(<SettingsDialog open={uiStore.getState().panels.includes('settings')} onClose={() => undefined} />);
    act(() => {
      openSettings('audio');
    });
    expect(uiStore.getState().panels).toContain('settings');
    expect(settingsTabStore.getState().tab).toBe('audio');
  });

  it('a feature tab is placed after Layout and before Languages and renders its own panel', async () => {
    seedRoom('guest');
    const user = userEvent.setup();
    mount([{ id: 'styling', label: 'Styling', render: () => <p>Styling panel</p> }, { id: 'hidden', label: 'Hidden', visible: false, render: () => <p>never</p> }]);
    expect(names().slice(-4)).toEqual(['Layout', 'Styling', 'Languages', 'About']);
    expect(names()).not.toContain('Hidden');
    await user.click(screen.getByRole('tab', { name: 'Styling' }));
    expect(screen.getByText('Styling panel')).toBeTruthy();
  });

  it('when the selected tab stops being offered (the role dropped) the first one is shown instead', () => {
    seedRoom('presenter', noRecording);
    settingsTabStore.setState({ tab: 'room' });
    mount();
    expect(screen.getByRole('tab', { name: 'Room', selected: true })).toBeTruthy();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('tab', { name: 'Room' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Video', selected: true })).toBeTruthy();
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
  });

  it('an unknown remembered tab falls back to the first one', () => {
    seedRoom('guest', noRecording);
    settingsTabStore.setState({ tab: 'does-not-exist' });
    mount();
    expect(screen.getByRole('tab', { name: 'Video', selected: true })).toBeTruthy();
  });

  it('closes with the close button and with Escape, and is not in the page while closed', async () => {
    seedRoom('guest');
    const user = userEvent.setup();
    const onClose = mount();
    await user.click(within(screen.getByRole('dialog', { name: 'Settings' })).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
    cleanup();
    render(<SettingsDialog open={false} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
