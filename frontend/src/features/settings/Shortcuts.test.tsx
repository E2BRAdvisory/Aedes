import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listShortcuts } from '../../app/services';
import { settingsStore } from '../../store/settingsStore';
import { Shortcuts } from './Shortcuts';

beforeEach(() => {
  settingsStore.getState().resetAll();
});
afterEach(cleanup);

describe('Shortcuts settings tab', () => {
  it('lists every registered shortcut with its key in a <kbd>', () => {
    render(<Shortcuts />);
    const rows = within(screen.getByRole('table', { name: 'Keyboard shortcuts' })).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(listShortcuts().length);
    expect(rows).toHaveLength(12);
    const keys = rows.map((r) => r.querySelector('kbd')?.textContent);
    expect(keys.sort().join('')).toBe('ACDEHKORSVWX');
    expect(screen.getByText('Mute or unmute the microphone')).toBeTruthy();
  });

  it('the master switch is an accessible switch bound to the setting', async () => {
    render(<Shortcuts />);
    const master = screen.getByRole('switch', { name: 'Keyboard shortcuts' });
    expect(master.getAttribute('aria-checked')).toBe('true');
    await userEvent.click(master);
    expect(settingsStore.getState().shortcuts).toBe(false);
    expect(master.getAttribute('aria-checked')).toBe('false');
  });

  it('each action has its own switch named after the action, disabled while the master is off', async () => {
    render(<Shortcuts />);
    const mic = screen.getByRole('switch', { name: 'Mute or unmute the microphone' });
    await userEvent.click(mic);
    expect(settingsStore.getState().disabledShortcuts).toEqual(['mic']);
    await userEvent.click(mic);
    expect(settingsStore.getState().disabledShortcuts).toEqual([]);
    await userEvent.click(screen.getByRole('switch', { name: 'Keyboard shortcuts' }));
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'Open the settings' }).disabled).toBe(true);
  });

  it('push-to-talk and screen-reader announcements are switches too', async () => {
    render(<Shortcuts />);
    await userEvent.click(screen.getByRole('switch', { name: 'Push-to-talk' }));
    expect(settingsStore.getState().pushToTalk).toBe(true);
    await userEvent.click(screen.getByRole('switch', { name: /Announce joins/ }));
    expect(settingsStore.getState().announcements).toBe(false);
  });
});
