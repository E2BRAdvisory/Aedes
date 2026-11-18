import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { moderationStore, type ModerationNotice } from '../../store/moderationStore';
import { Notices } from './Notices';
import { resetModerationState, toastTexts } from './testing';

beforeEach(resetModerationState);
afterEach(cleanup);

const push = (notice: Omit<ModerationNotice, 'id'>) => {
  act(() => {
    moderationStore.getState().push(notice);
  });
};

describe('Notices', () => {
  it('shows "X muted you" once and consumes the receipt', () => {
    render(<Notices />);
    push({ action: 'mute', byName: 'Ann' });
    expect(toastTexts()).toEqual(['Ann muted you']);
    expect(moderationStore.getState().notices).toEqual([]);
  });

  it('names the action for hide, stop screen and noise suppression', () => {
    render(<Notices />);
    push({ action: 'hide', byName: 'Ann' });
    push({ action: 'stop_screen', byName: 'Bo' });
    push({ action: 'noise_suppression', byName: 'Ann', enabled: false });
    push({ action: 'noise_suppression', byName: 'Ann', enabled: true });
    expect(toastTexts()).toEqual(['Ann turned off your camera', 'Bo stopped your screen share', 'Ann turned off noise suppression for you', 'Ann turned on noise suppression for you']);
  });

  it('shows the receipts that arrived before it was mounted', () => {
    moderationStore.getState().push({ action: 'mute', byName: 'Ann' });
    render(<Notices />);
    expect(toastTexts()).toEqual(['Ann muted you']);
  });

  it('renders a hostile moderator name as text', () => {
    const evil = '<b onmouseover="x()">m</b>';
    const { container } = render(<Notices />);
    push({ action: 'mute', byName: evil });
    expect(toastTexts()).toEqual([`${evil} muted you`]);
    expect(container.querySelector('b')).toBeNull();
  });
});
