import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { uiStore } from '../../store/uiStore';
import { PANEL_BREAKOUT } from './constants';
import { BreakoutPanel } from './Panel';
import { installFakeBreakout, resetBreakoutState, seedSelf, setState, stateOf } from './testing';

beforeEach(() => {
  resetBreakoutState();
  installFakeBreakout();
  seedSelf('presenter');
});
afterEach(() => {
  cleanup();
  resetBreakoutState();
  resetI18n();
});

describe('BreakoutPanel', () => {
  it('is closed until the panel is opened, then a labelled modal dialog with the setup (no session yet)', () => {
    render(<BreakoutPanel />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      uiStore.getState().open(PANEL_BREAKOUT);
    });
    const dialog = screen.getByRole('dialog', { name: 'Breakout rooms' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('button', { name: 'Open breakout rooms' })).toBeTruthy();
  });

  it('shows the rooms of the session when there is one, and the setup again when it is over', () => {
    render(<BreakoutPanel />);
    act(() => {
      uiStore.getState().open(PANEL_BREAKOUT);
    });
    setState(stateOf({ isManager: true, isMain: true, room: undefined, rooms: [], mainMembers: [] }));
    expect(screen.getByRole('button', { name: 'Close breakout rooms' })).toBeTruthy();
    setState(stateOf({ active: false }));
    expect(screen.getByRole('button', { name: 'Open breakout rooms' })).toBeTruthy();
  });

  it('Escape and the close button close it, and a half-typed setup does not outlive it', async () => {
    render(<BreakoutPanel />);
    const user = userEvent.setup();
    act(() => {
      uiStore.getState().open(PANEL_BREAKOUT);
    });
    await user.clear(screen.getByRole('textbox', { name: 'Name of room 1' }));
    await user.type(screen.getByRole('textbox', { name: 'Name of room 1' }), 'Draft');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uiStore.getState().panels).not.toContain(PANEL_BREAKOUT);
    act(() => {
      uiStore.getState().open(PANEL_BREAKOUT);
    });
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of room 1' })).value).toBe('Room 1');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
