import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { breakoutStore } from '../../store/breakoutStore';
import { BreakoutBanner } from './Banner';
import { PANEL_BREAKOUT } from './constants';
import { NOW, installFakeBreakout, resetBreakoutState, seedSelf, setState, stateOf, toasts, type FakeBreakout } from './testing';
import { uiStore } from '../../store/uiStore';
import { installErrorTexts } from '../moderation/testing';

let bo: FakeBreakout;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  resetBreakoutState();
  bo = installFakeBreakout();
  seedSelf('guest');
});
afterEach(() => {
  cleanup();
  resetBreakoutState();
  resetI18n();
  vi.useRealTimers();
});

const banner = (): HTMLElement => document.querySelector('.ae-bo-banner') as HTMLElement;
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

describe('BreakoutBanner: the strip of the session', () => {
  it('is an empty polite live region while there is no session (no height, nothing to read)', () => {
    const { container } = render(<BreakoutBanner />);
    const region = container.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.textContent).toBe('');
    setState({ ...stateOf(), active: false });
    expect(container.querySelector('.ae-bo-banner')).toBeNull();
  });

  it('in a sub-room: the room, the time left from the SERVER end and clock offset, and the actions of a guest', () => {
    render(<BreakoutBanner />);
    // the server clock is 30 s ahead of this one: 10 min on its clock are 9:30 on ours
    setState(stateOf({ now: NOW + 30_000 }), NOW);
    expect(within(banner()).getByText('Breakout room: Room 1')).toBeTruthy();
    expect(within(banner()).getByRole('timer').textContent).toContain('9:30');
    expect(within(banner()).getByRole('button', { name: 'Return to main room' })).toBeTruthy();
    expect(within(banner()).getByRole('button', { name: 'Ask for help' })).toBeTruthy();
    expect(within(banner()).queryByRole('button', { name: 'Manage rooms' })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(within(banner()).getByRole('timer').textContent).toContain('9:25');
  });

  it('the countdown is not a live region (it must not talk every second) and the session without an end shows none', () => {
    const { container } = render(<BreakoutBanner />);
    setState(stateOf());
    expect(within(banner()).getByRole('timer').getAttribute('aria-live')).toBe('off');
    expect(container.querySelector('[role="status"]')?.contains(banner())).toBe(true);
    setState(stateOf({ endsAt: 0 }));
    expect(within(banner()).queryByRole('timer')).toBeNull();
  });

  it('in the main room while the session is open: says so, with no return or help', () => {
    render(<BreakoutBanner />);
    setState(stateOf({ isMain: true, room: undefined }));
    expect(within(banner()).getByText('Breakout rooms are open')).toBeTruthy();
    expect(within(banner()).queryByRole('button', { name: 'Return to main room' })).toBeNull();
    expect(within(banner()).queryByRole('button', { name: 'Ask for help' })).toBeNull();
  });

  it('the last minute is Terracotta and SAYS it (not colour alone), from the time or from breakout.warning', () => {
    render(<BreakoutBanner />);
    setState(stateOf({ endsAt: NOW + 61_000 }));
    expect(banner().getAttribute('data-ending')).toBeNull();
    expect(within(banner()).queryByText('Ending soon')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(banner().getAttribute('data-ending')).toBe('true');
    expect(within(banner()).getByText('Ending soon')).toBeTruthy();
    // a warning for this very end counts too, before the local clock agrees
    setState(stateOf({ endsAt: NOW + 5 * 60_000 }));
    expect(banner().getAttribute('data-ending')).toBeNull();
    act(() => {
      breakoutStore.getState().setWarning({ endsAt: NOW + 5 * 60_000, remainingMs: 60_000 });
    });
    expect(banner().getAttribute('data-ending')).toBe('true');
    // a warning for another end does not
    act(() => {
      breakoutStore.getState().setWarning({ endsAt: NOW + 1, remainingMs: 60_000 });
    });
    expect(banner().getAttribute('data-ending')).toBeNull();
  });

  it('"Return to main room": only when the session allows it (or the user manages); the request goes out once and the button is busy meanwhile', async () => {
    render(<BreakoutBanner />);
    setState(stateOf({ allowReturn: false }));
    expect(within(banner()).queryByRole('button', { name: 'Return to main room' })).toBeNull();
    setState(stateOf({ allowReturn: false, isManager: true }));
    expect(within(banner()).getByRole('button', { name: 'Return to main room' })).toBeTruthy(); // a presenter may always
    setState(stateOf());
    let finish: () => void = () => undefined;
    bo.returnToMain.mockImplementation(() => new Promise((resolve) => { finish = () => { resolve({ ok: true, value: undefined }); }; }));
    const button = within(banner()).getByRole('button', { name: 'Return to main room' });
    await user().click(button);
    await user().click(button);
    expect(bo.returnToMain).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(button.getAttribute('aria-busy')).toBeNull();
  });

  it('a refused return or help is told in the language of the user', async () => {
    await installErrorTexts({ 'error.breakout.return_not_allowed': 'You cannot return to the main room right now.', 'error.breakout.help_pending': 'A help request is already pending.' });
    render(<BreakoutBanner />);
    setState(stateOf());
    bo.returnToMain.mockResolvedValueOnce({ ok: false, code: 'breakout.return_not_allowed' });
    await user().click(within(banner()).getByRole('button', { name: 'Return to main room' }));
    await vi.waitFor(() => { expect(toasts()).toContain('You cannot return to the main room right now.'); });
    bo.help.mockResolvedValueOnce({ ok: false, code: 'breakout.help_pending' });
    await user().click(within(banner()).getByRole('button', { name: 'Ask for help' }));
    await vi.waitFor(() => { expect(toasts()).toContain('A help request is already pending.'); });
  });

  it('"Ask for help" asks once, confirms, and shows "Help requested" (disabled) while the hub says so', async () => {
    render(<BreakoutBanner />);
    setState(stateOf());
    await user().click(within(banner()).getByRole('button', { name: 'Ask for help' }));
    expect(bo.help).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => { expect(toasts()).toContain('Your request was sent to the presenters.'); });
    setState(stateOf({ helpRequested: true }));
    const done = within(banner()).getByRole('button', { name: 'Help requested' });
    expect((done as HTMLButtonElement).disabled).toBe(true);
  });

  it('a manager gets "Manage rooms" (opens the panel), no help button, and a request for help with "Join room"', async () => {
    seedSelf('presenter');
    render(<BreakoutBanner />);
    setState(stateOf({ isManager: true, isMain: true, room: undefined }));
    expect(within(banner()).queryByRole('button', { name: 'Ask for help' })).toBeNull();
    await user().click(within(banner()).getByRole('button', { name: 'Manage rooms' }));
    expect(uiStore.getState().panels).toContain(PANEL_BREAKOUT);
    act(() => {
      breakoutStore.getState().pushHelp({ roomIndex: 1, roomName: 'Room 2', peerName: 'Bo', at: NOW });
    });
    expect(screen.getByText('Bo asked for help in Room 2.')).toBeTruthy();
    await user().click(screen.getByRole('button', { name: 'Join room' }));
    expect(bo.join).toHaveBeenCalledExactlyOnceWith(1);
    expect(screen.queryByText('Bo asked for help in Room 2.')).toBeNull(); // answered: gone
  });

  it('help requests are for managers only', () => {
    render(<BreakoutBanner />);
    setState(stateOf());
    act(() => {
      breakoutStore.getState().pushHelp({ roomIndex: 1, roomName: 'Room 2', peerName: 'Bo', at: NOW });
    });
    expect(screen.queryByText(/asked for help/)).toBeNull();
  });

  it('shows the move in progress, with the name of the room when it is known, and disables the actions meanwhile', () => {
    render(<BreakoutBanner />);
    setState(stateOf());
    act(() => {
      breakoutStore.getState().setMigration({ status: 'moving', roomName: 'Room 2', isMain: false, reason: 'host' });
    });
    expect(screen.getByText('Moving to Room 2…')).toBeTruthy();
    expect((within(banner()).getByRole<HTMLButtonElement>('button', { name: 'Return to main room' })).disabled).toBe(true);
    act(() => {
      breakoutStore.getState().setMigration({ status: 'moving', roomName: null, isMain: true, reason: null });
    });
    expect(screen.getByText('Moving to the other room…')).toBeTruthy();
    act(() => {
      breakoutStore.getState().endMigration();
    });
    expect(screen.queryByText(/Moving to/)).toBeNull();
  });

  it('a broadcast message is text, from a named sender, dismissable; the sender and the text are never markup', async () => {
    render(<BreakoutBanner />);
    act(() => {
      breakoutStore.getState().pushMessage({ message: '<img src=x onerror=alert(1)> back at 15:00', fromName: '<b>Ada</b>', fromPeerId: 'p1', at: NOW });
    });
    const note = document.querySelector('.ae-bo-note') as HTMLElement;
    expect(note.querySelector('img, b')).toBeNull();
    expect(note.textContent).toContain('Message from <b>Ada</b>');
    expect(note.textContent).toContain('<img src=x onerror=alert(1)> back at 15:00');
    await user().click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(document.querySelector('.ae-bo-note')).toBeNull();
  });

  it('when a move that was started from the strip ends (the button is gone), keyboard focus goes to the room, not to the page', () => {
    render(
      <>
        <main id="main" tabIndex={-1} />
        <BreakoutBanner />
      </>,
    );
    setState(stateOf());
    const button = within(banner()).getByRole('button', { name: 'Return to main room' });
    button.focus();
    act(() => {
      breakoutStore.getState().setMigration({ status: 'moving', roomName: null, isMain: true, reason: 'self' });
    });
    act(() => {
      breakoutStore.getState().endMigration();
      setState(stateOf({ isMain: true, room: undefined })); // the new room: no Return button any more
    });
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('every control is reachable and named by keyboard: Tab goes through the actions, Enter presses', async () => {
    render(<BreakoutBanner />);
    setState(stateOf());
    const u = user();
    await u.tab();
    expect(document.activeElement).toBe(within(banner()).getByRole('button', { name: 'Return to main room' }));
    await u.tab();
    expect(document.activeElement).toBe(within(banner()).getByRole('button', { name: 'Ask for help' }));
    await u.keyboard('{Enter}');
    expect(bo.help).toHaveBeenCalledTimes(1);
  });
});
