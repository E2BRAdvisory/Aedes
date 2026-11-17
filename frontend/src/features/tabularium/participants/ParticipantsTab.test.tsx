import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PeerInfo } from '../../../core/signaling/protocol.gen';
import { initI18n, resetI18n } from '../../../i18n';
import { peersStore } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { peerInfo } from '../../../store/testing';
import { compareParticipants, ParticipantsTab, SEARCH_ANNOUNCE_DEBOUNCE_MS } from './ParticipantsTab';

const seed = (self: PeerInfo, others: PeerInfo[]) => {
  act(() => {
    peersStore.getState().setPeers(self, others);
  });
};
const names = () => within(screen.getByRole('list', { name: 'Participants' })).getAllByRole('listitem').map((li) => li.querySelector('.ae-participant__name')?.textContent);

beforeEach(() => {
  peersStore.getState().reset();
  roomStore.setState({ connection: 'joined', serverInfo: null });
});
afterEach(() => {
  cleanup();
  resetI18n();
});

describe('ParticipantsTab', () => {
  it('shows a loading state while the join is in progress and an empty state when alone', () => {
    roomStore.setState({ connection: 'connecting' });
    render(<ParticipantsTab />);
    expect(screen.getByRole('status', { name: 'Loading participants' })).toBeTruthy();
    roomStore.setState({ connection: 'joined' });
    seed(peerInfo('me', { displayName: 'Me' }), []);
    expect(screen.getByText('No one else is here yet.')).toBeTruthy();
    expect(names()).toEqual(['Me']);
  });

  it('renders hostile names and roles as text, never as HTML', () => {
    const evil = '<img src=x onerror="alert(1)"><b>x</b>';
    seed(peerInfo('me'), [peerInfo('a', { displayName: evil })]);
    const { container } = render(<ParticipantsTab />);
    expect(screen.getByText(evil)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('keeps self first and orders the others by role, join time, then peerId (code units), deterministically', () => {
    seed(peerInfo('zz-me', { displayName: 'Me', role: 'host', joinedAt: 99 }), [
      peerInfo('g2', { displayName: 'G2', role: 'guest', joinedAt: 5 }),
      peerInfo('g1', { displayName: 'G1', role: 'guest', joinedAt: 5 }),
      peerInfo('p', { displayName: 'P', role: 'presenter', joinedAt: 9 }),
      peerInfo('h', { displayName: 'H', role: 'host', joinedAt: 7 }),
      peerInfo('g0', { displayName: 'G0', role: 'guest', joinedAt: 1 }),
    ]);
    render(<ParticipantsTab />);
    expect(names()).toEqual(['Me', 'H', 'P', 'G0', 'G1', 'G2']);
    expect(compareParticipants({ role: 'guest', joinedAt: 1, peerId: 'B' } as never, { role: 'guest', joinedAt: 1, peerId: 'a' } as never)).toBeLessThan(0);
  });

  it('filters by name, case and normalisation insensitive, with a no-match state; self stays', async () => {
    const user = userEvent.setup();
    seed(peerInfo('me', { displayName: 'Me' }), [peerInfo('a', { displayName: 'Zoë' }), peerInfo('b', { displayName: 'Bob' })]);
    render(<ParticipantsTab />);
    await user.type(screen.getByRole('searchbox', { name: 'Search participants' }), 'ZOË'.toLowerCase());
    expect(names()).toEqual(['Me', 'Zoë']);
    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'nobody');
    expect(names()).toEqual(['Me']);
    expect(screen.getByText('No participants match your search.')).toBeTruthy();
  });

  it('conveys media state and path by text, not only by colour', () => {
    seed(peerInfo('me'), [
      peerInfo('a', { displayName: 'A', media: { hasAudio: true, hasVideo: true, audio: false, video: true, screen: true, hand: true, rec: false, privacy: false } }),
      peerInfo('b', { displayName: 'B', media: { hasAudio: false, hasVideo: false, audio: false, video: false, screen: false, hand: false, rec: false, privacy: false } }),
    ]);
    act(() => {
      peersStore.getState().setPeerPath('a', 'direct');
      peersStore.getState().setPeerPath('b', 'relayed');
    });
    render(<ParticipantsTab />);
    const a = screen.getByRole('listitem', { name: 'A' });
    expect(within(a).getByRole('img', { name: 'Microphone muted' })).toBeTruthy();
    expect(within(a).getByRole('img', { name: 'Camera on' })).toBeTruthy();
    expect(within(a).getByRole('img', { name: 'Sharing screen' })).toBeTruthy();
    expect(within(a).getByRole('img', { name: 'Hand raised' })).toBeTruthy();
    expect(within(a).getByRole('img', { name: 'Direct peer-to-peer connection' }).textContent).toBe('P2P');
    const b = screen.getByRole('listitem', { name: 'B' });
    expect(within(b).getByRole('img', { name: 'No microphone' })).toBeTruthy();
    expect(within(b).getByRole('img', { name: 'No camera' })).toBeTruthy();
    expect(within(b).getByRole('img', { name: 'Relayed through TURN server' }).textContent).toBe('TURN');
    expect(within(b).queryByRole('img', { name: 'Hand raised' })).toBeNull();
  });

  it('marks self, shows OS/browser when supplied and calls the action slot with the row context', () => {
    seed(peerInfo('me', { displayName: 'Me' }), [peerInfo('a', { displayName: 'A', role: 'presenter' })]);
    const renderActions = vi.fn((c: { peerId: string; isSelf: boolean }) => <button>{`act-${c.peerId}`}</button>);
    render(<ParticipantsTab renderActions={renderActions} getClient={(id) => (id === 'a' ? { browser: 'Chrome 131', os: 'macOS 15' } : undefined)} />);
    expect(screen.getByRole('listitem', { name: 'Me (you)' }).hasAttribute('data-self')).toBe(true);
    expect(screen.getByText('Chrome 131 · macOS 15')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'act-a' })).toBeTruthy();
    expect(renderActions).toHaveBeenCalledWith({ peerId: 'a', isSelf: false, name: 'A', role: 'presenter' });
    expect(screen.getByText('Presenter')).toBeTruthy();
  });

  it('does not re-render rows for audio-level updates and re-renders only the row that changed', () => {
    seed(peerInfo('me'), [peerInfo('a', { displayName: 'A' }), peerInfo('b', { displayName: 'B' })]);
    const calls: string[] = [];
    const renderActions = (c: { peerId: string }) => {
      calls.push(c.peerId);
      return null;
    };
    render(<ParticipantsTab renderActions={renderActions} />);
    calls.length = 0;
    for (let i = 1; i <= 20; i++) {
      act(() => {
        peersStore.getState().setSpeaking('a', false, i / 20);
        peersStore.getState().setPeerPath('b', 'direct', i, i);
      });
    }
    // volume level and rtt/bitrate are not shown: only b's path change (first time) renders b once
    expect(calls.filter((c) => c === 'a')).toHaveLength(0);
    expect(calls.filter((c) => c === 'me')).toHaveLength(0);
    expect(calls.filter((c) => c === 'b')).toHaveLength(1);
    calls.length = 0;
    act(() => {
      peersStore.getState().setPeerStatus('a', { hand: true });
    });
    expect(calls).toEqual(['a']);
  });

  it('removes a peer that leaves and adds one that joins', () => {
    seed(peerInfo('me'), [peerInfo('a', { displayName: 'A' })]);
    render(<ParticipantsTab />);
    act(() => {
      peersStore.getState().removePeer('a');
      peersStore.getState().upsertPeer(peerInfo('c', { displayName: 'C' }));
    });
    expect(names()).toEqual(['name-me', 'C']);
  });
});

describe('search feedback', () => {
  it('has no live counter and announces only the debounced search outcome', () => {
    vi.useFakeTimers();
    try {
      seed(peerInfo('me', { displayName: 'Me' }), [peerInfo('a', { displayName: 'Zoe' })]);
      render(<ParticipantsTab />);
      const live = screen.getAllByRole('status');
      expect(live).toHaveLength(1);
      expect(live[0]?.textContent).toBe('');
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zo' } });
      expect(live[0]?.textContent).toBe('');
      act(() => {
        vi.advanceTimersByTime(SEARCH_ANNOUNCE_DEBOUNCE_MS);
      });
      expect(live[0]?.textContent).toBe('1 results');
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nobody' } });
      act(() => {
        vi.advanceTimersByTime(SEARCH_ANNOUNCE_DEBOUNCE_MS);
      });
      expect(live[0]?.textContent).toBe('No results');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps self visible; no "no match" message when self matches, message shown when it does not', () => {
    seed(peerInfo('me', { displayName: 'Marta' }), [peerInfo('a', { displayName: 'Zoe' })]);
    render(<ParticipantsTab />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'mar' } });
    expect(names()).toEqual(['Marta']);
    expect(screen.queryByText('No participants match your search.')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'qqq' } });
    expect(names()).toEqual(['Marta']);
    expect(screen.getByText('No participants match your search.')).toBeTruthy();
  });
});

describe('rename self', () => {
  const setup = (onRename?: (n: string) => Promise<{ ok: true } | { ok: false; code: string }>) => {
    seed(peerInfo('me', { displayName: 'Me' }), []);
    render(<ParticipantsTab {...(onRename ? { onRename } : {})} />);
  };

  it('is offered only with a callback and hidden when the identity name is locked', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Rename me' })).toBeNull();
    cleanup();
    roomStore.setState({ serverInfo: { identity: { nameLocked: true } } as never });
    setup(() => Promise.resolve({ ok: true }));
    expect(screen.queryByRole('button', { name: 'Rename me' })).toBeNull();
  });

  it('submits the trimmed name and closes on success', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn(() => Promise.resolve({ ok: true as const }));
    setup(onRename);
    await user.click(screen.getByRole('button', { name: 'Rename me' }));
    const input = screen.getByRole('textbox', { name: 'Your display name' });
    expect(document.activeElement).toBe(input);
    await user.clear(input);
    await user.type(input, '  Nuovo  {Enter}');
    expect(onRename).toHaveBeenCalledWith('Nuovo');
    expect(screen.queryByRole('textbox', { name: 'Your display name' })).toBeNull();
  });

  it('shows room.name_taken and peer.name_locked inline and keeps the editor open', async () => {
    await initI18n({
      storage: null,
      root: null,
      languages: ['en'],
      search: '',
      loader: (_language, ns) =>
        Promise.resolve(ns === 'toasts' ? { 'error.room.name_taken': 'That name is already used in this room.', 'error.peer.name_locked': 'Your name is verified and cannot be changed.' } : {}),
    });
    const user = userEvent.setup();
    const onRename = vi.fn().mockResolvedValueOnce({ ok: false, code: 'room.name_taken' }).mockResolvedValueOnce({ ok: false, code: 'peer.name_locked' });
    setup(onRename);
    await user.click(screen.getByRole('button', { name: 'Rename me' }));
    await user.type(screen.getByRole('textbox', { name: 'Your display name' }), 'x{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('already used');
    await user.keyboard('{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('cannot be changed');
    expect(screen.getByRole('textbox', { name: 'Your display name' }).getAttribute('aria-invalid')).toBe('true');
  });

  it('rejects an empty or over-long name locally and cancels with Escape', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn(() => Promise.resolve({ ok: true as const }));
    setup(onRename);
    await user.click(screen.getByRole('button', { name: 'Rename me' }));
    const input = screen.getByRole('textbox', { name: 'Your display name' });
    await user.clear(input);
    await user.keyboard('{Enter}');
    expect(screen.getByRole('alert')).toBeTruthy();
    await user.type(input, 'a'.repeat(65));
    await user.keyboard('{Enter}');
    expect(onRename).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Your display name' })).toBeNull();
  });
});
