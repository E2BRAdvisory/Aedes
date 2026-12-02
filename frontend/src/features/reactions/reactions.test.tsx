// P5-T02: the reactions bar and the floating emoji.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setChat, type ChatApi } from '../../app/services';
import { resetI18n } from '../../i18n';
import { chatStore } from '../../store/chatStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { announcer } from '../../ui/announcer';
import { sounds } from '../../ui/sounds';
import { toastQueue } from '../../ui/toastQueue';
import { ROOM_EMOJI } from '../tabularium/chat/emoji';
import { BURST_LIFETIME_MS, FloatingReactions, RoomEmoji } from '.';

const nothing = () => Promise.resolve({ ok: true as const, missed: [] });
let roomEmoji: ReturnType<typeof vi.fn<ChatApi['roomEmoji']>>;

beforeEach(() => {
  chatStore.getState().reset();
  toastQueue.clear();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' })]);
  roomStore.setState({ selfPeerId: 'me' });
  roomEmoji = vi.fn<ChatApi['roomEmoji']>(() => ({ ok: true, missed: [] }));
  setChat({ active: true, send: () => Promise.resolve({ ok: true, msgId: 'm', missed: [] }), edit: nothing, remove: nothing, react: nothing, roomEmoji });
});
afterEach(() => {
  cleanup();
  setChat(null);
  resetI18n();
  vi.useRealTimers();
  vi.restoreAllMocks();
  roomStore.setState({ selfPeerId: null });
});

describe('RoomEmoji', () => {
  it('renders nothing while closed', () => {
    render(<RoomEmoji open={false} onClose={() => undefined} />);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('sends the emoji that is pressed, keeps the bar open, and shows only ones the server accepts', async () => {
    render(<RoomEmoji open onClose={() => undefined} />);
    const bar = screen.getByRole('toolbar', { name: 'Reactions' });
    expect(bar.querySelectorAll('.ae-room-emoji__item')).toHaveLength(ROOM_EMOJI.length);
    await userEvent.click(screen.getByRole('button', { name: '\u{1F389}' }));
    expect(roomEmoji).toHaveBeenCalledWith('\u{1F389}');
    expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('focuses the first emoji on open, closes on Escape and gives the focus back', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const { rerender } = render(<RoomEmoji open onClose={onClose} />);
    expect(document.activeElement?.textContent).toBe(ROOM_EMOJI[0]);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
    rerender(<RoomEmoji open={false} onClose={onClose} />);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('says so when the reaction was not sent (rate limit, no connection)', async () => {
    roomEmoji.mockReturnValueOnce({ ok: false, code: 'not_sent' });
    render(<RoomEmoji open onClose={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: '\u{1F44D}' }));
    expect(toastQueue.getSnapshot().map((t) => t.message)).toEqual(['The reaction could not be sent']);
  });
});

describe('FloatingReactions', () => {
  it('draws a burst per room emoji, plays the emoji tone, announces it for screen readers, and removes it after its lifetime', () => {
    vi.useFakeTimers();
    const play = vi.spyOn(sounds, 'play').mockResolvedValue(true);
    const said = vi.spyOn(announcer, 'announce');
    const { container } = render(<FloatingReactions />);
    expect(container.querySelector('.ae-burst')).toBeNull();
    act(() => {
      chatStore.getState().addBurst('\u{1F389}', 'p1', 1);
      chatStore.getState().addBurst('\u{1F44D}', 'me', 2);
    });
    expect(container.querySelectorAll('.ae-burst')).toHaveLength(2);
    expect(container.querySelector('.ae-burst-layer')?.getAttribute('aria-hidden')).toBe('true');
    expect(play).toHaveBeenCalledWith('emoji');
    expect(said.mock.calls.map((c) => c[0])).toEqual(['Ada reacted with \u{1F389}', 'You reacted with \u{1F44D}']);
    act(() => {
      vi.advanceTimersByTime(BURST_LIFETIME_MS + 1);
    });
    expect(container.querySelector('.ae-burst')).toBeNull();
    expect(chatStore.getState().bursts).toEqual([]);
  });

  it('does not replay what was already there at mount, and releases its timers on unmount', () => {
    vi.useFakeTimers();
    chatStore.getState().addBurst('\u{1F389}', 'p1', 1);
    const play = vi.spyOn(sounds, 'play').mockResolvedValue(true);
    const { unmount } = render(<FloatingReactions />);
    expect(play).not.toHaveBeenCalled();
    act(() => {
      chatStore.getState().addBurst('\u{1F44F}', 'p1', 2);
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
