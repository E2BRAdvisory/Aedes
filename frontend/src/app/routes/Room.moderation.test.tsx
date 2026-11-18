import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetModerationState, seedRoom } from '../../features/moderation/testing';
import { roomStore } from '../../store/roomStore';
import { Room } from './Room';

beforeEach(resetModerationState);
afterEach(cleanup);

const request = { roomId: 'abc-room' } as Parameters<typeof Room>[0]['request'];

describe('Room: moderation and end states (P4-T17)', () => {
  it('shows the moderation menu to a presenter and replaces the room with the end screen on denial', () => {
    seedRoom('presenter', []);
    render(<Room request={request} />);
    expect(screen.getByRole('button', { name: 'Moderation' })).toBeTruthy();
    act(() => {
      roomStore.getState().setDenied('full');
    });
    expect(screen.getByRole('heading', { level: 1, name: 'This room is full' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Moderation' })).toBeNull();
    expect(document.querySelectorAll('main')).toHaveLength(1);
  });

  it('has no moderation menu for a guest', () => {
    seedRoom('guest', []);
    render(<Room request={request} />);
    expect(screen.queryByRole('button', { name: 'Moderation' })).toBeNull();
  });
});
