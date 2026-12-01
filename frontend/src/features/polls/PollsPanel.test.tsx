// P5-T10: the panel (list on join, live updates, the form, the room limit).
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { PollsPanel } from './PollsPanel';
import { loadEnglish, mockPolls, pollView, resetPollsState, seedRoom } from './testing';

beforeEach(async () => {
  resetPollsState();
  await loadEnglish();
  seedRoom('guest');
});
afterEach(() => {
  cleanup();
  resetPollsState();
});

const setPolls = (...n: number[]): void => {
  act(() => {
    collabStore.getState().setPolls(n.map((i) => pollView(i)));
  });
};
const questions = (): string[] => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);

describe('PollsPanel: the list', () => {
  it('no polls: an empty state and the New poll button', () => {
    render(<PollsPanel api={mockPolls()} />);
    expect(screen.getByText('No polls yet. Start one to ask the room.')).toBeTruthy();
    expect(screen.getByText('0 polls')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New poll' })).toBeTruthy();
  });

  it('a late joiner sees the polls of room.joined, newest first, with the right count', () => {
    setPolls(1, 2, 3);
    render(<PollsPanel api={mockPolls()} />);
    expect(questions()).toEqual(['Question 3?', 'Question 2?', 'Question 1?']);
    expect(screen.getByText('3 polls')).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });

  it('one poll is "1 poll"', () => {
    setPolls(1);
    render(<PollsPanel api={mockPolls()} />);
    expect(screen.getByText('1 poll')).toBeTruthy();
  });

  it('follows poll.update (a new poll on top, votes of an existing one in place) and poll.deleted live', () => {
    setPolls(1, 2);
    render(<PollsPanel api={mockPolls()} />);
    act(() => {
      collabStore.getState().upsertPoll(pollView(3));
    });
    expect(questions()).toEqual(['Question 3?', 'Question 2?', 'Question 1?']);
    act(() => {
      collabStore.getState().upsertPoll(pollView(1, { totalVotes: 2, myVote: 1, options: [{ text: 'Yes', votes: 1 }, { text: 'No', votes: 1 }] }));
    });
    const card = screen.getByRole('article', { name: 'Question 1?' });
    expect(within(card).getByText('2 votes')).toBeTruthy();
    expect(within(card).getByRole<HTMLInputElement>('radio', { name: /No/ }).checked).toBe(true);
    act(() => {
      collabStore.getState().removePoll(pollView(2).id);
    });
    expect(questions()).toEqual(['Question 3?', 'Question 1?']);
    expect(screen.getByText('2 polls')).toBeTruthy();
  });

  it('a poll list pushed to replace the view (poll.list) replaces what is shown', () => {
    setPolls(1, 2);
    render(<PollsPanel api={mockPolls()} />);
    setPolls(9);
    expect(questions()).toEqual(['Question 9?']);
  });

  it('closing a poll is visible live: it turns Closed and its radios are off', () => {
    setPolls(1);
    render(<PollsPanel api={mockPolls()} />);
    act(() => {
      collabStore.getState().upsertPoll(pollView(1, { open: false }));
    });
    expect(screen.getByText('Closed')).toBeTruthy();
    expect(screen.getAllByRole('radio')[0]?.closest('fieldset')?.disabled).toBe(true);
  });

  it('a creator or presenter sees the actions on the polls they may manage only', () => {
    act(() => {
      collabStore.getState().setPolls([pollView(1, { isMine: true }), pollView(2)]);
    });
    render(<PollsPanel api={mockPolls()} />);
    expect(within(screen.getByRole('article', { name: 'Question 1?' })).queryByRole('button', { name: 'Close poll' })).not.toBeNull();
    expect(within(screen.getByRole('article', { name: 'Question 2?' })).queryByRole('button', { name: 'Close poll' })).toBeNull();
  });

  it('a presenter manages every poll', () => {
    seedRoom('presenter');
    setPolls(1, 2);
    render(<PollsPanel api={mockPolls()} />);
    expect(screen.getAllByRole('button', { name: 'Close poll' })).toHaveLength(2);
  });
});

describe('PollsPanel: creating', () => {
  it('New poll opens the form with the question focused (the button goes while it is open); Cancel closes it and returns the focus to New poll', async () => {
    const user = userEvent.setup();
    render(<PollsPanel api={mockPolls()} />);
    await user.click(screen.getByRole('button', { name: 'New poll' }));
    expect(screen.getByRole('form', { name: 'New poll' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New poll' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Question' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'New poll' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New poll' }));
  });

  it('a created poll closes the form; the poll itself arrives with the push, not from the ack', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollsPanel api={api} />);
    await user.click(screen.getByRole('button', { name: 'New poll' }));
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Lunch?');
    await user.type(screen.getByRole('textbox', { name: 'Option 1' }), 'Pizza');
    await user.type(screen.getByRole('textbox', { name: 'Option 2' }), 'Pasta');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => {
      expect(screen.queryByRole('form', { name: 'New poll' })).toBeNull();
    });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('article')).toBeNull(); // nothing is invented locally
    act(() => {
      collabStore.getState().upsertPoll(pollView(1, { question: 'Lunch?', isMine: true }));
    });
    expect(screen.getByRole('article', { name: 'Lunch?' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New poll' }));
  });

  it('with the room at its maximum the button is off and says why; the limit comes from the server announcement', () => {
    seedRoom('guest', { pollMaxPerRoom: 2 });
    setPolls(1, 2);
    render(<PollsPanel api={mockPolls()} />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'New poll' });
    expect(button.disabled).toBe(true);
    expect(screen.getByText('The room holds 2 polls at most. Delete one to start another.')).toBeTruthy();
    expect(button.getAttribute('aria-describedby')).toBe('ae-polls-full');
    // a poll deleted frees the slot
    act(() => {
      collabStore.getState().removePoll(pollView(1).id);
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'New poll' }).disabled).toBe(false);
    expect(screen.queryByText(/The room holds/)).toBeNull();
  });
});
