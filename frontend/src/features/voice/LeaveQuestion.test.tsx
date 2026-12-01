import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setVoice } from '../../app/services';
import { resetI18n } from '../../i18n';
import { VoiceLeaveQuestion } from './LeaveQuestion';
import { fakeVoice, putVoice, resetVoiceState, type FakeVoice } from './testing';

let api: FakeVoice;
beforeEach(() => {
  resetVoiceState();
  api = fakeVoice();
  setVoice(api);
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetVoiceState();
});

describe('VoiceLeaveQuestion', () => {
  it('is absent until the user said "leave"', () => {
    render(<VoiceLeaveQuestion />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks, with the focus on Stay so that a stray Enter never leaves', async () => {
    render(<VoiceLeaveQuestion />);
    putVoice({ leavePending: true });
    const dialog = screen.getByRole('alertdialog', { name: 'Leave the room?' });
    expect(within(dialog).getByText('You asked to leave by voice. Say yes or no, or use the buttons.')).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Stay' }));
    await userEvent.setup().keyboard('{Enter}');
    expect(api.calls).toEqual([{ name: 'cancelLeave', args: [] }]);
  });

  it('Leave confirms; Escape and the close button say no', async () => {
    render(<VoiceLeaveQuestion />);
    putVoice({ leavePending: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Leave' }));
    expect(api.calls).toEqual([{ name: 'confirmLeave', args: [] }]);
    api.calls.length = 0;
    await user.keyboard('{Escape}');
    expect(api.calls).toEqual([{ name: 'cancelLeave', args: [] }]);
    api.calls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(api.calls).toEqual([{ name: 'cancelLeave', args: [] }]);
  });

  it('goes away when the controller closes the question (a no by voice, or the ten seconds)', () => {
    render(<VoiceLeaveQuestion />);
    putVoice({ leavePending: true });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    putVoice({ leavePending: false });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('answers through the engine of the moment (a rejoin builds a new one)', async () => {
    render(<VoiceLeaveQuestion />);
    putVoice({ leavePending: true });
    const next = fakeVoice();
    setVoice(next);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Leave' }));
    expect(api.calls).toEqual([]);
    expect(next.calls).toEqual([{ name: 'confirmLeave', args: [] }]);
  });
});
