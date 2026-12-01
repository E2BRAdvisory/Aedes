// P5-T10: the notice of a poll somebody else started (announcement, toast with an action, what is NOT news).
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { announcer } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { PANEL_POLLS } from './panel';
import { NEWS_WINDOW_MS, newPollOf, PollsNotices } from './PollsNotices';
import { loadEnglish, pollView, resetPollsState, seedRoom } from './testing';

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

/** A poll the hub just created (`createdAt` is the server clock; the test clock has no offset). */
const upsert = (n: number, over = {}): void => {
  act(() => {
    collabStore.getState().upsertPoll(pollView(n, { createdAt: Date.now(), ...over }));
  });
};
const snapshot = (...polls: number[]): void => {
  act(() => {
    collabStore.getState().setPolls(polls.map((n) => pollView(n)));
  });
};
const polite = (): string => announcer.getSnapshot().polite.message;

describe('newPollOf', () => {
  it('is the appended poll when nothing else changed, null otherwise', () => {
    const [a, b, c] = [pollView(1), pollView(2), pollView(3)] as const;
    expect(newPollOf([a], [a, b])).toBe(b);
    expect(newPollOf([a, b], [a, b, c])).toBe(c);
    expect(newPollOf([a, b], [a, b])).toBeNull(); // same list (a language change)
    expect(newPollOf([a, b], [b, c])).toBeNull(); // another list (a breakout move)
    expect(newPollOf([a], [a, b, c])).toBeNull(); // several at once (a resume)
    expect(newPollOf([], [a])).toBe(a);
    expect(newPollOf([a], [pollView(1, { question: 'edited' }), b])).toBe(b); // the votes of an old one may change at the same time
  });
});

describe('PollsNotices', () => {
  it('a poll started by somebody else: a toast names the starter, quotes the question and offers to open the polls (the toast is the live region: no second announcement)', () => {
    render(<PollsNotices />);
    upsert(1, { question: 'Lunch?', creatorName: 'Ann' });
    expect(polite()).toBe('');
    const [toast] = toastQueue.getSnapshot();
    expect(toast).toMatchObject({ kind: 'info', title: 'Ann started a poll', message: 'Lunch?', actionLabel: 'View polls' });
    toast?.onAction?.();
    expect(uiStore.getState().panels).toContain(PANEL_POLLS);
  });

  it('the toast quotes a long question cut to 100 characters (the panel shows it whole)', () => {
    render(<PollsNotices />);
    upsert(1, { question: 'q'.repeat(300) });
    const message = toastQueue.getSnapshot()[0]?.message ?? '';
    expect(Array.from(message)).toHaveLength(100);
    expect(message.endsWith('…')).toBe(true);
  });

  it('with the polls panel already open only a polite announcement: the card is right there', () => {
    render(<PollsNotices />);
    act(() => {
      uiStore.getState().open(PANEL_POLLS);
    });
    upsert(1, { creatorName: 'Ann', question: 'Lunch?' });
    expect(polite()).toBe('Ann started a poll: Lunch?');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('my own poll is not news', () => {
    render(<PollsNotices />);
    upsert(1, { isMine: true });
    expect(polite()).toBe('');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('a vote or a close on an existing poll is not news', () => {
    snapshot(1);
    render(<PollsNotices />);
    upsert(1, { totalVotes: 3 });
    upsert(1, { open: false });
    expect(polite()).toBe('');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('the polls a late joiner finds and a move to another room replace the list: no notice', () => {
    render(<PollsNotices />);
    snapshot(1, 2, 3); // room.joined
    expect(toastQueue.getSnapshot()).toHaveLength(0);
    snapshot(7, 8); // breakout: another room, other polls
    expect(polite()).toBe('');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('a late joiner whose room holds exactly ONE old poll sees the list go from none to one: that is not news either', () => {
    render(<PollsNotices />);
    act(() => {
      collabStore.getState().setPolls([pollView(1, { createdAt: Date.now() - NEWS_WINDOW_MS - 1000 })]);
    });
    expect(polite()).toBe('');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('the age is read on the server clock: a client clock that runs ahead does not make a fresh poll old', () => {
    roomStore.setState({ clockOffsetMs: -10 * 60_000 }); // the server is ten minutes behind the client
    render(<PollsNotices />);
    act(() => {
      collabStore.getState().upsertPoll(pollView(1, { createdAt: Date.now() - 10 * 60_000 }));
    });
    expect(toastQueue.getSnapshot()[0]?.title).toBe('Alice started a poll');
  });

  it('the toast goes with the room: leaving dismisses it', () => {
    const { unmount } = render(<PollsNotices />);
    upsert(1);
    expect(toastQueue.getSnapshot()).toHaveLength(1);
    unmount();
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('says nothing when the server has polls off', () => {
    const w = roomStore.getState().serverInfo;
    roomStore.setState({ serverInfo: w === null ? null : { ...w, features: { ...w.features, polls: false } } });
    render(<PollsNotices />);
    upsert(1);
    expect(polite()).toBe('');
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('two polls started one after the other update the one toast in place', () => {
    render(<PollsNotices />);
    upsert(1, { creatorName: 'Ann' });
    upsert(2, { creatorName: 'Bo' });
    expect(toastQueue.getSnapshot()).toHaveLength(1);
    expect(toastQueue.getSnapshot()[0]?.title).toBe('Bo started a poll');
  });
});
