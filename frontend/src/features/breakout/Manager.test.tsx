import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { breakoutStore } from '../../store/breakoutStore';
import { roomStore } from '../../store/roomStore';
import { installErrorTexts } from '../moderation/testing';
import { BreakoutManager } from './Manager';
import { BreakoutSetup } from './Setup';
import { NOW, installFakeBreakout, member, resetBreakoutState, roomView, seedSelf, setState, stateOf, toasts, type FakeBreakout } from './testing';

let bo: FakeBreakout;
beforeEach(() => {
  resetBreakoutState();
  bo = installFakeBreakout();
  seedSelf('presenter', [
    { id: 'p1', name: 'Bo' },
    { id: 'p2', name: 'Cy' },
    { id: 'p3', name: '<b>Di</b>' },
  ]);
});
afterEach(() => {
  cleanup();
  resetBreakoutState();
  resetI18n();
});

const u = () => userEvent.setup();
const field = (name: string): HTMLInputElement => screen.getByRole<HTMLInputElement>('spinbutton', { name });

describe('BreakoutSetup: open a session', () => {
  it('opens with the defaults: two rooms named in the language of the user, 30 minutes, return allowed, nobody assigned', async () => {
    render(<BreakoutManager />);
    await u().click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(bo.open).toHaveBeenCalledExactlyOnceWith({ rooms: ['Room 1', 'Room 2'], durationMin: 30, allowReturn: true, assignments: {} });
  });

  it('a manual assignment goes out by peer id; "Stay in the main room" takes it back', async () => {
    render(<BreakoutManager />);
    const user = u();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Bo' }), 'Room 2');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Cy' }), 'Room 1');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Cy' }), 'Stay in the main room');
    await user.click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(bo.open.mock.calls[0]?.[0].assignments).toEqual({ p1: 1 });
  });

  it('the names, the duration and the switch are what the request says; names are trimmed', async () => {
    render(<BreakoutManager />);
    const user = u();
    await user.clear(screen.getByRole('textbox', { name: 'Name of room 1' }));
    await user.type(screen.getByRole('textbox', { name: 'Name of room 1' }), '  Design  ');
    await user.clear(field('Duration in minutes'));
    await user.type(field('Duration in minutes'), '0');
    await user.click(screen.getByRole('switch', { name: 'Participants may return to the main room by themselves' }));
    await user.click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(bo.open).toHaveBeenCalledExactlyOnceWith({ rooms: ['Design', 'Room 2'], durationMin: 0, allowReturn: false, assignments: {} });
  });

  it('the number of rooms grows and shrinks keeping what was typed; assignments to a room that is gone are dropped', async () => {
    render(<BreakoutManager />);
    const user = u();
    await user.clear(screen.getByRole('textbox', { name: 'Name of room 2' }));
    await user.type(screen.getByRole('textbox', { name: 'Name of room 2' }), 'Lab');
    await user.clear(field('Number of rooms'));
    await user.type(field('Number of rooms'), '4');
    expect(screen.getAllByRole('textbox', { name: /Name of room/ })).toHaveLength(4);
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of room 2' })).value).toBe('Lab');
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of room 4' })).value).toBe('Room 4');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Bo' }), 'Room 4');
    await user.clear(field('Number of rooms'));
    await user.type(field('Number of rooms'), '2');
    expect(screen.getAllByRole('textbox', { name: /Name of room/ })).toHaveLength(2);
    expect((screen.getByRole<HTMLSelectElement>('combobox', { name: 'Room for Bo' })).value).toBe('-1');
    await user.click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(bo.open.mock.calls[0]?.[0]).toMatchObject({ rooms: ['Room 1', 'Lab'], assignments: {} });
  });

  it('the number of rooms never goes above the ceiling of the hub (limits.breakoutMaxRooms) nor 20', async () => {
    roomStore.setState({ serverInfo: { features: {}, limits: { breakoutMaxRooms: 3 }, server: { version: '1' }, identity: {} } as never });
    render(<BreakoutManager />);
    const user = u();
    expect(field('Number of rooms').max).toBe('3');
    await user.clear(field('Number of rooms'));
    await user.type(field('Number of rooms'), '9');
    expect(screen.getAllByRole('textbox', { name: /Name of room/ })).toHaveLength(3);
  });

  it('"Shuffle" spreads everybody over the rooms; "Clear assignments" empties it', async () => {
    const { rerender } = render(<BreakoutSetup random={() => 0} />);
    const user = u();
    await user.click(screen.getByRole('button', { name: 'Shuffle' }));
    const rooms = ['Bo', 'Cy', '<b>Di</b>'].map((n) => (screen.getByRole<HTMLSelectElement>('combobox', { name: `Room for ${n}` })).value);
    expect(rooms.every((v) => v === '0' || v === '1')).toBe(true);
    expect(rooms.filter((v) => v === '0').length).toBeGreaterThanOrEqual(1);
    expect(rooms.filter((v) => v === '1').length).toBeGreaterThanOrEqual(1);
    await user.click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(Object.keys(bo.open.mock.calls[0]?.[0].assignments ?? {}).sort()).toEqual(['p1', 'p2', 'p3']);
    rerender(<BreakoutSetup random={() => 0} />);
    await user.click(screen.getByRole('button', { name: 'Clear assignments' }));
    expect(['Bo', 'Cy', '<b>Di</b>'].every((n) => (screen.getByRole<HTMLSelectElement>('combobox', { name: `Room for ${n}` })).value === '-1')).toBe(true);
  });

  it('refuses a setup the hub would refuse, and says why (an empty name, a duration out of range, a name over 40)', async () => {
    render(<BreakoutManager />);
    const user = u();
    const open = screen.getByRole<HTMLButtonElement>('button', { name: 'Open breakout rooms' });
    await user.clear(screen.getByRole('textbox', { name: 'Name of room 1' }));
    expect(open.disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('Every room needs a name of up to 40 characters.');
    await user.type(screen.getByRole('textbox', { name: 'Name of room 1' }), 'A');
    expect(open.disabled).toBe(false);
    await user.clear(field('Duration in minutes'));
    await user.type(field('Duration in minutes'), '241');
    expect(open.disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('Enter a whole number of minutes between 0 and 240.');
    await user.click(open);
    expect(bo.open).not.toHaveBeenCalled();
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of room 2' })).maxLength).toBe(40);
  });

  it('Enter in a field submits (the form), once, while the request is out', async () => {
    let finish: () => void = () => undefined;
    bo.open.mockImplementation(() => new Promise((resolve) => { finish = () => { resolve({ ok: true, value: { sessionId: 's', rooms: [] } }); }; }));
    render(<BreakoutManager />);
    const user = u();
    await user.type(screen.getByRole('textbox', { name: 'Name of room 1' }), '{Enter}');
    await user.type(screen.getByRole('textbox', { name: 'Name of room 1' }), '{Enter}');
    expect(bo.open).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
  });

  it('only people still in the room are assigned (one who left meanwhile is not sent), and the hub\'s "skipped" is told', async () => {
    render(<BreakoutManager />);
    const user = u();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Bo' }), 'Room 1');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Room for Cy' }), 'Room 2');
    act(() => {
      seedSelf('presenter', [{ id: 'p2', name: 'Cy' }, { id: 'p3', name: '<b>Di</b>' }]); // Bo left
    });
    bo.open.mockResolvedValueOnce({ ok: true, value: { sessionId: 's', rooms: [{ index: 0, name: 'Room 1' }], skipped: ['p9'] } });
    await user.click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    expect(bo.open.mock.calls[0]?.[0].assignments).toEqual({ p2: 1 });
    await vi.waitFor(() => { expect(toasts()).toContain('Some participants had left and were not assigned: 1'); });
  });

  it('a refusal of the hub is told in the language of the user and the form stays', async () => {
    await installErrorTexts({ 'error.breakout.already_open': 'Breakout rooms are already open.' });
    bo.open.mockResolvedValueOnce({ ok: false, code: 'breakout.already_open' });
    render(<BreakoutManager />);
    await u().click(screen.getByRole('button', { name: 'Open breakout rooms' }));
    await vi.waitFor(() => { expect(toasts()).toContain('Breakout rooms are already open.'); });
    expect(screen.getByRole('button', { name: 'Open breakout rooms' })).toBeTruthy();
  });

  it('names of participants are text, never markup', () => {
    render(<BreakoutManager />);
    expect(document.querySelector('.ae-bo-assign b')).toBeNull();
    expect(screen.getByText('<b>Di</b>')).toBeTruthy();
  });
});

describe('BreakoutManager: a session is open', () => {
  const active = (over: Parameters<typeof stateOf>[0] = {}) =>
    stateOf({
      isManager: true,
      isMain: true,
      room: undefined,
      mainMembers: [member('me', 'Me', true), member('p3', 'Di')],
      rooms: [roomView(0, 'Room 1', [member('p1', 'Bo'), member('p2', 'Cy', true)], { peerName: 'Bo', at: NOW }), roomView(1, 'Room 2', [])],
      ...over,
    });

  it('shows every room with who is in it, who asked for help, and how long is left', () => {
    vi.useFakeTimers({ toFake: ['Date'] }); // only the clock: the time left is read from it
    vi.setSystemTime(NOW);
    render(<BreakoutManager />);
    setState(active());
    expect(screen.getByRole('heading', { name: 'Main room' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Room 1/ }).textContent).toContain('(2)');
    expect(screen.getByText('Bo asked for help')).toBeTruthy();
    expect(screen.getAllByText('presenter')).toHaveLength(2); // Cy, and the user (who is a presenter too)

    expect(screen.getByText('(you)')).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toContain('10:00');
    expect(screen.getByText('Rooms open: 2')).toBeTruthy();
    expect(screen.getByText('Participants may return by themselves')).toBeTruthy();
    setState(active({ endsAt: 0, allowReturn: false }));
    expect(screen.getByText('No time limit')).toBeTruthy();
    expect(screen.getByText('Participants cannot return by themselves')).toBeTruthy();
    vi.useRealTimers();
  });

  it('moves a participant: the room (or the main room) is the answer of a select; the user themself is not movable from here', async () => {
    render(<BreakoutManager />);
    setState(active());
    const user = u();
    expect(screen.queryByRole('combobox', { name: 'Move Me to' })).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Move Bo to' }), 'Room 2');
    expect(bo.move).toHaveBeenLastCalledWith('p1', 1);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Move Bo to' }), 'Main room');
    expect(bo.move).toHaveBeenLastCalledWith('p1', -1);
    bo.move.mockResolvedValueOnce({ ok: true, value: { moved: false } });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Move Cy to' }), 'Room 1');
    await vi.waitFor(() => { expect(toasts()).toContain('Cy is already there.'); });
  });

  it('"Join" moves the manager itself (to a room, or "Go to main room"); the room the manager is in is not offered', async () => {
    render(<BreakoutManager />);
    setState(active());
    const user = u();
    expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Go to main room' })).disabled).toBe(true); // already there
    await user.click(within(screen.getByRole('heading', { name: /Room 2/ }).closest('li') as HTMLElement).getByRole('button', { name: 'Join' }));
    expect(bo.join).toHaveBeenLastCalledWith(1);
    setState(active({ isMain: false, room: { index: 1, name: 'Room 2' } }));
    expect((within(screen.getByRole('heading', { name: /Room 2/ }).closest('li') as HTMLElement).getByRole<HTMLButtonElement>('button', { name: 'Join' })).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Go to main room' }));
    expect(bo.join).toHaveBeenLastCalledWith(-1);
  });

  it('the actions wait while the user is moving', () => {
    render(<BreakoutManager />);
    setState(active());
    act(() => {
      breakoutStore.getState().setMigration({ status: 'moving', roomName: 'Room 2', isMain: false, reason: 'self' });
    });
    for (const b of screen.getAllByRole('button', { name: 'Join' })) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it('broadcasts to every room (no room index) or to one, counts to 300, and says how many were reached', async () => {
    render(<BreakoutManager />);
    setState(active());
    const user = u();
    const box = screen.getByRole('textbox', { name: 'Message to the rooms' });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
    expect(send.disabled).toBe(true);
    await user.type(box, 'Five minutes left');
    expect(screen.getByText('17/300')).toBeTruthy();
    await user.click(send);
    expect(bo.broadcast).toHaveBeenLastCalledWith('Five minutes left');
    await vi.waitFor(() => { expect(toasts()).toContain('Message sent. Participants reached: 3'); });
    expect((box as HTMLTextAreaElement).value).toBe('');
    await user.type(box, 'Hello room two');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Send to' }), 'Room 2');
    await user.click(send);
    expect(bo.broadcast).toHaveBeenLastCalledWith('Hello room two', 1);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Send to' }), 'Main room');
    await user.type(box, 'x'.repeat(301));
    expect(send.disabled).toBe(true); // over the limit: nothing goes out
  });

  it('closing asks first (an alertdialog whose focus starts on Cancel), and only the confirmation closes', async () => {
    render(<BreakoutManager />);
    setState(active());
    const user = u();
    await user.click(screen.getByRole('button', { name: 'Close breakout rooms' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Close the breakout rooms?' });
    expect(dialog.textContent).toContain('Everybody goes back to the main room.');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(bo.close).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(bo.close).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Close breakout rooms' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close breakout rooms' }));
    expect(bo.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
  });

  it('a manager view that came without its rooms says so and offers a refresh (the hub trims a very large snapshot)', async () => {
    render(<BreakoutManager />);
    setState(active({ rooms: undefined, mainMembers: undefined }));
    expect(screen.getByText('Loading the rooms…')).toBeTruthy();
    await u().click(screen.getByRole('button', { name: 'Refresh' }));
    expect(bo.refresh).toHaveBeenCalledTimes(1);
    setState(active());
    expect(screen.queryByText('Loading the rooms…')).toBeNull();
  });

  it('names of participants and rooms are text, never markup', () => {
    render(<BreakoutManager />);
    setState(active({ rooms: [roomView(0, '<i>Lab</i>', [member('p1', '<img src=x onerror=alert(1)>')])] }));
    expect(document.querySelector('.ae-bo-active i, .ae-bo-active img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});
