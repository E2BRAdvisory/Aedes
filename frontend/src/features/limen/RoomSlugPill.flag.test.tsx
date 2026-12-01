import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { RoomSlugPill } from './RoomSlugPill';

beforeEach(() => {
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});
afterEach(cleanup);

describe('RoomSlugPill and the share_room flag (P5-T24)', () => {
  it('is a copy button while nothing turns it off', () => {
    render(<RoomSlugPill slug="standup" />);
    expect(screen.getByRole('button', { name: 'Copy invite link for room standup' })).toBeTruthy();
  });

  it('with main.share_room off shows the slug as text, without a button, a tooltip or a way to the invite link', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { share_room: false } }) });
    const { container } = render(<RoomSlugPill slug="standup" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.textContent).toBe('standup');
    expect(container.querySelector('.ae-limen__slug--static')).not.toBeNull();
  });

  it('shows the slug as text, not as markup', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { share_room: false } }) });
    const { container } = render(<RoomSlugPill slug="<b>x</b>" />);
    expect(container.querySelector('b')).toBeNull();
  });
});
