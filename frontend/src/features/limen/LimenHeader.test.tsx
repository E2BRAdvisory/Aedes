import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService } from '../../app/services';
import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { LimenHeader } from './LimenHeader';
import { addPair, resetLimenState, seedLimen } from './limenTesting';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';

beforeEach(resetLimenState);
afterEach(() => {
  cleanup();
  resetI18n();
});

describe('LimenHeader', () => {
  it('composes monogram, slug, ICE status and the slot, as a banner landmark', () => {
    seedLimen();
    render(
      <LimenHeader slug="ae-room-1">
        <button type="button">Moderation</button>
      </LimenHeader>,
    );
    expect(screen.getByRole('banner')).not.toBeNull();
    const brand = screen.getByRole('img', { name: 'Aedes' });
    expect(brand.querySelector('svg.ae-mark')).not.toBeNull();
    expect(brand.textContent).toBe('Aedes');
    expect(screen.getByRole('button', { name: /Copy invite link for room ae-room-1/ })).not.toBeNull();
    expect(screen.getByText('No one else yet')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Moderation' })).not.toBeNull();
  });

  it('uses the URL slug until the store knows the room', () => {
    render(<LimenHeader slug="from-url" />);
    expect(screen.getByRole('button', { name: /room from-url/ })).not.toBeNull();
  });

  it('tab order: slug, ICE status, key fingerprint, slot controls', async () => {
    window.history.replaceState(null, '', `/join/ae-room-1#clavis=${KEY}`);
    await act(async () => {
      await clavisService.capture('ae-room-1');
    });
    act(() => {
      clavisService.installRelayCodec({ setRelayCodec: () => undefined });
    });
    seedLimen();
    addPair('a', 'connected', 'direct', 12);
    render(
      <LimenHeader slug="ae-room-1">
        <button type="button">Slot</button>
      </LimenHeader>,
    );
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      await userEvent.tab();
      seen.push((document.activeElement as HTMLElement).className.split(' ')[0] ?? '');
    }
    expect(seen).toEqual(['ae-limen__slug', 'ae-ice__chip', 'ae-clavis__chip', expect.stringContaining('ae-button'), '']);
    expect(document.activeElement?.textContent).toBe('Slot');
  });

  it('signaling reconnecting: a neutral badge apart from the ICE status, which keeps reporting the media', () => {
    seedLimen();
    addPair('a', 'connected', 'direct', 12);
    const { container } = render(<LimenHeader slug="ae-room-1" />);
    expect(container.querySelector('.ae-limen__signaling')).toBeNull();
    act(() => {
      roomStore.getState().setConnection('resuming');
    });
    expect(container.querySelector('.ae-limen__signaling')?.textContent).toBe('Reconnecting');
    expect(container.querySelector('.ae-limen__signaling')?.getAttribute('role')).toBeNull(); // the banner is the one live region
    expect(screen.getAllByRole('status').filter((n) => /Reconnecting/.test(n.textContent)).length).toBe(1);
    expect(container.querySelector('.ae-ice')?.getAttribute('data-kind')).toBe('direct');
  });

  it('in a breakout the copied link points at the main room', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    seedLimen('joined', 'breakout-1');
    act(() => {
      roomStore.setState({ mainRoomId: 'main-room' });
    });
    render(<LimenHeader slug="breakout-1" />);
    await userEvent.click(screen.getByRole('button', { name: /Copy invite link for room breakout-1/ }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/join/main-room`);
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });
});
