// P5-T10: the polls UI mounted in the room page over the real runtime (More menu, late joiner, create, vote, live updates, notices, lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, roomJoinedPayload } from '../../core/signaling/testing/MockSignalingBus';
import { loadEnglish, pollView, POLL_ID } from '../../features/polls/testing';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { uiStore } from '../../store/uiStore';
import { toastQueue } from '../../ui/toastQueue';
import { bootRig, otherPeer, ROOM, settle, TS, type Rig } from '../roomTesting';
import { clavisService, getPolls, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let rig: Rig;
let stubs: { restore: () => void };

/** What the hub puts in a poll view (the validator of the client checks it). */
const wire = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...pollView(n, { createdAt: TS }), ...over });

interface MountOptions {
  polls?: Record<string, unknown>[];
  pollsFeature?: boolean;
}

async function mountRoom(options: MountOptions = {}): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  await r.runtime.dispose();
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'poll.create') {
      r.mock.ack(socket, frame.id, true, { pollId: POLL_ID(50) });
      return true;
    }
    if (frame.type === 'poll.vote' || frame.type === 'poll.close' || frame.type === 'poll.delete') {
      r.mock.ack(socket, frame.id, true);
      return true;
    }
    if (frame.type === 'room.join' && options.polls !== undefined) {
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], polls: options.polls }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  r.mock.welcomeOver = { features: { ...(r.mock.welcomeOver.features as Record<string, unknown>), polls: options.pollsFeature !== false } };
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const openPolls = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.click(screen.getByTestId('dock-more'));
  await user.click(screen.getByRole('menuitem', { name: 'Polls' }));
  return screen.getByRole('dialog', { name: 'Polls' });
};

beforeEach(async () => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  toastQueue.clear();
  await loadEnglish();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  toastQueue.clear();
  resetI18n();
  vi.useRealTimers();
});

describe('Room: polls', () => {
  it('a late joiner opens More > Polls and finds the polls of the room.joined snapshot, newest first', async () => {
    await mountRoom({ polls: [wire(1), wire(2, { isMine: false, creatorName: 'Bo' })] });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openPolls(user);
    expect(within(dialog).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Question 2?', 'Question 1?']);
    expect(within(dialog).getByText('2 polls')).toBeTruthy();
    // the snapshot is not news
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('creating a poll sends poll.create with the cleaned draft; the card appears with the push of the hub, not before', async () => {
    const r = await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openPolls(user);
    await user.click(within(dialog).getByRole('button', { name: 'New poll' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Question' }), ' Lunch? ');
    await user.type(within(dialog).getByRole('textbox', { name: 'Option 1' }), 'Pizza');
    await user.type(within(dialog).getByRole('textbox', { name: 'Option 2' }), 'pizza');
    await user.click(within(dialog).getByRole('button', { name: 'Add option' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Option 3' }), 'Pasta');
    await user.click(within(dialog).getByRole('switch', { name: 'Anonymous: voters are not shown' }));
    await user.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    await act(async () => {
      await settle(20);
    });
    const frames = r.frames('poll.create');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload).toEqual({ question: 'Lunch?', options: ['Pizza', 'Pasta'], anonymous: true });
    expect(within(dialog).queryByRole('article')).toBeNull();
    act(() => {
      r.mock.push(r.mock.socket, 'poll.update', { poll: wire(50, { question: 'Lunch?', isMine: true, anonymous: true }), createdBy: 'self' }, { roomId: ROOM });
    });
    expect(within(dialog).getByRole('article', { name: 'Lunch?' })).toBeTruthy();
    expect(within(dialog).queryByRole('form')).toBeNull();
  });

  it('a form the hub would refuse is not sent', async () => {
    const r = await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openPolls(user);
    await user.click(within(dialog).getByRole('button', { name: 'New poll' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Question' }), 'Q');
    await user.type(within(dialog).getByRole('textbox', { name: 'Option 1' }), 'same');
    await user.type(within(dialog).getByRole('textbox', { name: 'Option 2' }), 'SAME');
    await user.click(within(dialog).getByRole('button', { name: 'Create poll' }));
    expect(r.frames('poll.create')).toHaveLength(0);
    expect(within(dialog).getByText('Add at least 2 different options.')).toBeTruthy();
  });

  it('voting sends poll.vote with the index; the live poll.update with the vote checks the radio; retracting sends -1', async () => {
    const r = await mountRoom({ polls: [wire(1)] });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openPolls(user);
    await user.click(within(dialog).getByRole('radio', { name: /No/ }));
    expect(r.frames('poll.vote')).toHaveLength(0); // choosing is not voting
    await user.click(within(dialog).getByRole('button', { name: 'Vote' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('poll.vote')[0]?.payload).toEqual({ pollId: POLL_ID(1), option: 1 });
    act(() => {
      r.mock.push(r.mock.socket, 'poll.update', { poll: wire(1, { myVote: 1, totalVotes: 1, options: [{ text: 'Yes', votes: 0 }, { text: 'No', votes: 1, voters: ['Ada'] }] }) }, { roomId: ROOM });
    });
    expect(within(dialog).getByRole<HTMLInputElement>('radio', { name: /No/ }).checked).toBe(true);
    expect(within(dialog).getByText('Voted by Ada')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Retract my vote' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('poll.vote').at(-1)?.payload).toEqual({ pollId: POLL_ID(1), option: -1 });
  });

  it('the creator closes the own poll; a poll.deleted push removes a card even while the dialog is open', async () => {
    const r = await mountRoom({ polls: [wire(1, { isMine: true }), wire(2)] });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openPolls(user);
    expect(within(dialog).getAllByRole('button', { name: 'Close poll' })).toHaveLength(1); // only the own poll
    await user.click(within(dialog).getByRole('button', { name: 'Close poll' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('poll.close')[0]?.payload).toEqual({ pollId: POLL_ID(1) });
    act(() => {
      r.mock.push(r.mock.socket, 'poll.deleted', { pollId: POLL_ID(2), deletedBy: OTHER_PEER }, { roomId: ROOM });
    });
    expect(within(dialog).getAllByRole('article')).toHaveLength(1);
  });

  it('a poll started by somebody else raises a toast that can open the panel', async () => {
    const r = await mountRoom();
    act(() => {
      r.mock.push(r.mock.socket, 'poll.update', { poll: wire(7, { question: 'Dinner?', creatorName: 'Bo' }), createdBy: OTHER_PEER }, { roomId: ROOM });
    });
    const [toast] = toastQueue.getSnapshot();
    expect(toast).toMatchObject({ title: 'Bo started a poll', message: 'Dinner?', actionLabel: 'View polls' });
    act(() => {
      toast?.onAction?.();
    });
    expect(screen.getByRole('dialog', { name: 'Polls' })).toBeTruthy();
  });

  it('with polls off on the server there is no menu entry and the panel does not open', async () => {
    await mountRoom({ pollsFeature: false });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(screen.getByTestId('dock-more'));
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy(); // the menu is open, only this entry is gone
    expect(screen.queryByRole('menuitem', { name: 'Polls' })).toBeNull();
    await user.keyboard('{Escape}');
    act(() => {
      uiStore.getState().open('polls');
    });
    expect(screen.queryByRole('dialog', { name: 'Polls' })).toBeNull();
  });

  it('leaving the room releases the commands, the listeners and the panel', async () => {
    const r = await mountRoom({ polls: [wire(1)] });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await openPolls(user);
    expect(getPolls().active).toBe(true);
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(getPolls().active).toBe(false);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(uiStore.getState().panels).not.toContain('polls');
    expect(collabStore.getState().polls).toEqual([]);
  });
});
