import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { setRoomBackground } from '../../app/services';
import { fakeRoomBackground } from './roomBackgroundTesting';
import { useStylingTab } from './stylingTab';

function Probe() {
  const tab = useStylingTab();
  return (
    <div>
      <span data-testid="meta">{`${tab.id}|${tab.label}|${String(tab.visible)}`}</span>
      {tab.render()}
    </div>
  );
}

beforeEach(() => {
  setRoomBackground(fakeRoomBackground().api);
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});
afterEach(() => {
  cleanup();
  setRoomBackground(null);
});

describe('useStylingTab', () => {
  it('is the "Styling" tab with the theme and the room background', () => {
    render(<Probe />);
    expect(screen.getByTestId('meta').textContent).toBe('styling|Styling|true');
    expect(screen.getByRole('heading', { name: 'Theme' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Room background' })).toBeTruthy();
  });

  it('stays while one of the two is on, goes when both are off', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { styling: false } }) });
    const { unmount } = render(<Probe />);
    expect(screen.getByTestId('meta').textContent).toContain('|true');
    unmount();
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { styling: false, room_background: false } }) });
    render(<Probe />);
    expect(screen.getByTestId('meta').textContent).toContain('|false');
  });
});
