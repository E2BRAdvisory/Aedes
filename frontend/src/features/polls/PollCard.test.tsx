// P5-T10: one poll (results, voting, retracting, close and delete rights, errors, a poll deleted while voting).
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PollView } from '../../core/signaling/protocol.gen';
import { collabStore } from '../../store/collabStore';
import { announcer } from '../../ui/announcer';
import { PollCard } from './PollCard';
import { PollsPanel } from './PollsPanel';
import { loadEnglish, mockPolls, pollView, resetPollsState, seedRoom, toastTexts } from './testing';

beforeEach(async () => {
  resetPollsState();
  await loadEnglish();
  seedRoom('guest');
  announcer.clear();
});
afterEach(() => {
  cleanup();
  resetPollsState();
});

const radio = (name: string): HTMLInputElement => screen.getByRole('radio', { name: new RegExp(name) });

const results = (over: Partial<PollView> = {}): PollView =>
  pollView(1, {
    totalVotes: 4,
    myVote: 0,
    options: [
      { text: 'Yes', votes: 3, voters: ['Ann', 'Bo', 'Me'] },
      { text: 'No', votes: 1, voters: ['Cy'] },
    ],
    ...over,
  });

describe('PollCard: what it shows', () => {
  it('is a labelled article: the question, who started it, open, the vote count, and each option with its count and share', () => {
    render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    const card = screen.getByRole('article', { name: 'Question 1?' });
    expect(within(card).getByRole('heading', { level: 3, name: 'Question 1?' })).toBeTruthy();
    expect(within(card).getByText('Started by Alice')).toBeTruthy();
    expect(within(card).getByText('Open')).toBeTruthy();
    expect(within(card).getByText('4 votes')).toBeTruthy();
    expect(radio('Yes').closest('label')?.textContent).toContain('3 · 75%');
    expect(radio('No').closest('label')?.textContent).toContain('1 · 25%');
  });

  it('"1 vote" in the singular, "Started by you" for the creator', () => {
    render(<PollCard poll={pollView(1, { isMine: true, totalVotes: 1 })} role="guest" api={mockPolls()} />);
    expect(screen.getByText('1 vote')).toBeTruthy();
    expect(screen.getByText('Started by you')).toBeTruthy();
  });

  it('names the voters of each option; an anonymous poll names nobody and says so', () => {
    const { rerender } = render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    expect(screen.getByText('Voted by Ann, Bo, Me')).toBeTruthy();
    expect(screen.getByText('Voted by Cy')).toBeTruthy();
    rerender(<PollCard poll={results({ anonymous: true, options: [{ text: 'Yes', votes: 3 }, { text: 'No', votes: 1 }] })} role="guest" api={mockPolls()} />);
    expect(screen.queryByText(/^Voted by/)).toBeNull();
    expect(screen.getByText('Anonymous')).toBeTruthy();
  });

  it('shows every text as text: markup in a question, an option or a voter name is not interpreted', () => {
    const evil = '<img src=x onerror=alert(1)>';
    render(<PollCard poll={pollView(1, { question: evil, creatorName: evil, options: [{ text: evil, votes: 1, voters: [evil] }, { text: 'b', votes: 0 }], totalVotes: 1 })} role="guest" api={mockPolls()} />);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getAllByText(evil, { exact: false }).length).toBeGreaterThan(0);
  });

  it('the radio of my vote is the checked one', () => {
    render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    expect(radio('Yes').checked).toBe(true);
    expect(radio('No').checked).toBe(false);
  });

  it('no votes yet: 0 and 0%, no division by zero', () => {
    render(<PollCard poll={pollView(1)} role="guest" api={mockPolls()} />);
    expect(radio('Yes').closest('label')?.textContent).toContain('0 · 0%');
  });

  it('the bar width is a custom property (tokens and CSS decide the rest)', () => {
    render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    const fills = document.querySelectorAll<HTMLElement>('.ae-poll__fill');
    expect(fills[0]?.style.getPropertyValue('--ae-poll-share')).toBe('75%');
    expect(fills[1]?.style.getPropertyValue('--ae-poll-share')).toBe('25%');
  });
});

describe('PollCard: voting', () => {
  const voteButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Vote' });

  it('choosing an option sends nothing; the Vote button sends the choice (its index); the announcement is polite', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    expect(voteButton().disabled).toBe(true); // nothing chosen yet
    await user.click(radio('No'));
    expect(radio('No').checked).toBe(true);
    expect(api.vote).not.toHaveBeenCalled();
    await user.click(voteButton());
    expect(api.vote).toHaveBeenCalledTimes(1);
    expect(api.vote).toHaveBeenCalledWith(pollView(1).id, 1);
    await waitFor(() => {
      expect(announcer.getSnapshot().polite.message).toBe('Vote recorded');
    });
  });

  it('the arrow keys move the selection of the group WITHOUT sending a vote per step (the hub rate-limits and a stray vote is a real vote); Vote sends the last one', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    await user.click(radio('Yes'));
    await user.keyboard('{ArrowDown}{ArrowUp}{ArrowDown}');
    expect(radio('No').checked).toBe(true);
    expect(api.vote).not.toHaveBeenCalled();
    await user.click(voteButton());
    expect(api.vote).toHaveBeenCalledTimes(1);
    expect(api.vote).toHaveBeenCalledWith(pollView(1).id, 1);
  });

  it('the keyboard works end to end: Tab to the group, Space chooses, Tab to Vote, Enter sends', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    await user.tab();
    expect(document.activeElement).toBe(radio('Yes'));
    await user.keyboard(' ');
    expect(api.vote).not.toHaveBeenCalled();
    await user.tab();
    expect(document.activeElement).toBe(voteButton());
    await user.keyboard('{Enter}');
    expect(api.vote).toHaveBeenCalledWith(pollView(1).id, 0);
  });

  it('the choice starts at my vote (Vote is off while it is the vote already held) and follows the room view when it changes my vote', () => {
    const { rerender } = render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    expect(radio('Yes').checked).toBe(true);
    expect(voteButton().disabled).toBe(true);
    rerender(<PollCard poll={results({ myVote: 1 })} role="guest" api={mockPolls()} />); // the vote was recorded, or changed from another tab
    expect(radio('No').checked).toBe(true);
    expect(radio('Yes').checked).toBe(false);
    rerender(<PollCard poll={results({ myVote: -1 })} role="guest" api={mockPolls()} />); // retracted
    expect(radio('No').checked).toBe(false);
  });

  it('a poll closed while a choice was picked but not sent shows my recorded vote (or none), not the unsent choice', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PollCard poll={results()} role="guest" api={mockPolls()} />);
    await user.click(radio('No')); // picked, never sent: my vote on record is "Yes"
    rerender(<PollCard poll={results({ open: false })} role="guest" api={mockPolls()} />);
    expect(radio('Yes').checked).toBe(true);
    expect(radio('No').checked).toBe(false);
    cleanup();
    const second = render(<PollCard poll={pollView(1)} role="guest" api={mockPolls()} />);
    await user.click(radio('No')); // no vote on record
    second.rerender(<PollCard poll={pollView(1, { open: false })} role="guest" api={mockPolls()} />);
    expect(radio('Yes').checked).toBe(false);
    expect(radio('No').checked).toBe(false);
  });

  it('a choice not sent yet survives updates that do not change my vote (other people voting)', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PollCard poll={pollView(1)} role="guest" api={mockPolls()} />);
    await user.click(radio('No'));
    rerender(<PollCard poll={pollView(1, { totalVotes: 3, options: [{ text: 'Yes', votes: 3 }, { text: 'No', votes: 0 }] })} role="guest" api={mockPolls()} />);
    expect(radio('No').checked).toBe(true);
    expect(voteButton().disabled).toBe(false);
  });

  it('"Retract my vote" is there only when the user voted, and sends -1', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    const { rerender } = render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    expect(screen.queryByRole('button', { name: 'Retract my vote' })).toBeNull();
    rerender(<PollCard poll={results()} role="guest" api={api} />);
    await user.click(screen.getByRole('button', { name: 'Retract my vote' }));
    expect(api.vote).toHaveBeenCalledWith(pollView(1).id, -1);
    await waitFor(() => {
      expect(announcer.getSnapshot().polite.message).toBe('Vote removed');
    });
  });

  it('a second Vote while the first is in flight sends nothing', async () => {
    let release: (v: { ok: true }) => void = () => undefined;
    const api = mockPolls();
    api.vote.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    await user.click(radio('Yes'));
    await user.click(voteButton());
    await user.click(radio('No'));
    await user.click(voteButton());
    expect(api.vote).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ ok: true });
      await Promise.resolve();
    });
    await user.click(voteButton());
    expect(api.vote).toHaveBeenCalledTimes(2);
    expect(api.vote).toHaveBeenLastCalledWith(pollView(1).id, 1);
  });

  it('a vote the hub refuses is a toast with the text of the code; the choice stays so that it can be sent again', async () => {
    const api = mockPolls({ vote: { ok: false, code: 'poll.closed' } });
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1)} role="guest" api={api} />);
    await user.click(radio('Yes'));
    await user.click(voteButton());
    await waitFor(() => {
      expect(toastTexts()).toEqual(['This poll is closed.']);
    });
    expect(radio('Yes').checked).toBe(true);
    expect(voteButton().disabled).toBe(false);
  });

  it('a closed poll cannot be voted on: the group is disabled, there is no Vote button, results stay, the leading option is marked, there is no retract button', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={results({ open: false })} role="guest" api={api} />);
    expect(screen.getByText('Closed')).toBeTruthy();
    expect(radio('Yes').closest('fieldset')?.disabled).toBe(true); // a disabled fieldset disables its radios
    expect(screen.queryByRole('button', { name: 'Vote' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retract my vote' })).toBeNull();
    expect(radio('Yes').closest('.ae-poll__option')?.getAttribute('data-leading')).toBe('true');
    expect(radio('No').closest('.ae-poll__option')?.getAttribute('data-leading')).toBe('false');
    expect(screen.getAllByText('Most votes')).toHaveLength(1); // said in words, next to the leading option only
    expect(radio('Yes').closest('label')?.textContent).toContain('Most votes');
    await user.click(radio('No'));
    expect(api.vote).not.toHaveBeenCalled();
  });
});

describe('PollCard: who may close and delete', () => {
  it.each([
    ['guest', false, false],
    ['guest', true, true],
    ['presenter', false, true],
    ['host', false, true],
  ] as const)('role %s, own poll %s: close and delete offered = %s', (role, isMine, offered) => {
    render(<PollCard poll={pollView(1, { isMine })} role={role} api={mockPolls()} />);
    expect(screen.queryByRole('button', { name: 'Close poll' }) !== null).toBe(offered);
    expect(screen.queryByRole('button', { name: 'Delete poll' }) !== null).toBe(offered);
  });

  it('a closed poll can still be deleted but not closed again', () => {
    render(<PollCard poll={pollView(1, { open: false, isMine: true })} role="guest" api={mockPolls()} />);
    expect(screen.queryByRole('button', { name: 'Close poll' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete poll' })).toBeTruthy();
  });

  it('"Close poll" sends the close and announces it', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1, { isMine: true })} role="guest" api={api} />);
    await user.click(screen.getByRole('button', { name: 'Close poll' }));
    expect(api.close).toHaveBeenCalledWith(pollView(1).id);
    await waitFor(() => {
      expect(announcer.getSnapshot().polite.message).toBe('Poll closed');
    });
  });

  it('"Delete poll" asks first with the focus on Cancel; Cancel returns the focus to the button; the confirmation deletes', async () => {
    const api = mockPolls();
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1, { isMine: true })} role="guest" api={api} />);
    await user.click(screen.getByRole('button', { name: 'Delete poll' }));
    const group = screen.getByRole('group', { name: 'Delete this poll for everyone?' });
    expect(api.remove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(within(group).getByRole('button', { name: 'Cancel' }));
    await user.keyboard('{Enter}'); // Enter on the focused Cancel
    expect(screen.queryByRole('group', { name: 'Delete this poll for everyone?' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete poll' }));
    await user.click(screen.getByRole('button', { name: 'Delete poll' }));
    await user.click(within(screen.getByRole('group', { name: 'Delete this poll for everyone?' })).getByRole('button', { name: 'Delete poll' }));
    expect(api.remove).toHaveBeenCalledWith(pollView(1).id);
  });

  it('a refused delete (the hub says no) is a toast and the question closes again', async () => {
    const api = mockPolls({ remove: { ok: false, code: 'auth.forbidden' } });
    const user = userEvent.setup();
    render(<PollCard poll={pollView(1, { isMine: true })} role="guest" api={api} />);
    await user.click(screen.getByRole('button', { name: 'Delete poll' }));
    await user.click(within(screen.getByRole('group', { name: 'Delete this poll for everyone?' })).getByRole('button', { name: 'Delete poll' }));
    await waitFor(() => {
      expect(toastTexts().length).toBe(1);
    });
    expect(screen.queryByRole('group', { name: 'Delete this poll for everyone?' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete poll' }));
  });
});

describe('PollCard: a poll deleted while the user is voting', () => {
  it('the card goes with the poll.deleted push; the hub then answers poll.not_found and that is a toast, with nothing set on the gone card', async () => {
    let release: (v: { ok: false; code: string }) => void = () => undefined;
    const api = mockPolls();
    api.vote.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => {
      collabStore.getState().setPolls([pollView(1)]);
    });
    const user = userEvent.setup();
    render(<PollsPanel api={api} />);
    await user.click(radio('Yes'));
    await user.click(screen.getByRole('button', { name: 'Vote' }));
    act(() => {
      collabStore.getState().removePoll(pollView(1).id); // poll.deleted
    });
    expect(screen.queryByRole('article')).toBeNull();
    await act(async () => {
      release({ ok: false, code: 'poll.not_found' });
      await Promise.resolve();
    });
    expect(toastTexts()).toEqual(['This poll no longer exists.']);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
