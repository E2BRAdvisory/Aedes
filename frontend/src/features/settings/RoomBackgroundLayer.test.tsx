import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { resetRoomScopedStores } from '../../store/bindings';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { RoomBackgroundLayer } from './RoomBackgroundLayer';
import { fakeRoomBackground, type FakeRoomBackground } from './roomBackgroundTesting';

let fake: FakeRoomBackground;
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};
const layer = (container: HTMLElement): HTMLElement | null => container.querySelector<HTMLElement>('[data-testid="room-background"]');

beforeEach(() => {
  fake = fakeRoomBackground();
  settingsStore.getState().resetAll();
  resetRoomScopedStores();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});
afterEach(cleanup);

describe('RoomBackgroundLayer', () => {
  it('draws nothing without a picture', async () => {
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    expect(layer(container)).toBeNull();
  });

  it('shows a preset from the app files, as decoration, dimmed with the setting', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    settingsStore.getState().set('roomBackgroundDim', 0.6);
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    const el = layer(container);
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(el?.style.getPropertyValue('--rbg-dim')).toBe('0.6');
    const img = el?.querySelector('img');
    expect(img?.getAttribute('src')).toBe('/images/room-background/ardesia.webp');
    expect(img?.getAttribute('alt')).toBe('');
    expect(fake.created).toEqual([]); // a preset needs no object URL
  });

  it('never dims past 80 percent, whatever the stored value', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-lava');
    settingsStore.getState().set('roomBackgroundDim', 1);
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    expect(layer(container)?.style.getPropertyValue('--rbg-dim')).toBe('0.8');
  });

  it('shows an upload through an object URL and releases it when the room unmounts', async () => {
    fake.uploads.set('bg-00000000-0000-4000-8000-000000000001', 'mine.png');
    settingsStore.getState().set('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000001');
    const { container, unmount } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('blob:test/1');
    unmount();
    expect(fake.revoked).toEqual(['blob:test/1']);
  });

  it('releases the previous object URL when the picture changes', async () => {
    fake.uploads.set('bg-00000000-0000-4000-8000-000000000001', 'a.png');
    fake.uploads.set('bg-00000000-0000-4000-8000-000000000002', 'b.png');
    settingsStore.getState().set('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000001');
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    act(() => {
      settingsStore.getState().set('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000002');
    });
    await flush();
    expect(fake.revoked).toEqual(['blob:test/1']);
    expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('blob:test/2');
    act(() => {
      settingsStore.getState().set('roomBackgroundImage', null);
    });
    await flush();
    expect(layer(container)).toBeNull();
    expect(fake.revoked).toEqual(['blob:test/1', 'blob:test/2']);
  });

  it('frees a picture that was opened after the room went away', async () => {
    fake.uploads.set('bg-00000000-0000-4000-8000-000000000001', 'a.png');
    settingsStore.getState().set('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000001');
    const { unmount } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    unmount(); // before the picture has been read
    await flush();
    expect(fake.created).toEqual(fake.revoked);
  });

  it('shows nothing, without an error, for an upload that is gone', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000009');
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    expect(layer(container)).toBeNull();
  });

  it('drops a picture the browser cannot decode', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-basalto');
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(layer(container)).toBeNull();
  });

  describe('scope', () => {
    it('with "only this room" shows the picture remembered for this room, else the global one', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
      settingsStore.getState().set('roomBackgroundScope', 'room');
      fake.rooms.set('standup', 'preset-lava');
      const { container, rerender } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
      await flush();
      expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('/images/room-background/lava.webp');
      rerender(<RoomBackgroundLayer api={fake.api} roomId="other-room" />);
      await flush();
      expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('/images/room-background/ardesia.webp');
    });

    it('follows the room of the session (the main room for a breakout room) once the join has answered', async () => {
      settingsStore.getState().set('roomBackgroundScope', 'room');
      fake.rooms.set('main-room', 'preset-calce');
      roomStore.setState({ roomId: 'main-room-b1', mainRoomId: 'main-room' });
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="main-room-b1" />);
      await flush();
      expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('/images/room-background/calce.webp');
    });

    it('reacts when the choice for this room changes or is removed', async () => {
      settingsStore.getState().set('roomBackgroundScope', 'room');
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
      await flush();
      expect(layer(container)).toBeNull();
      await act(async () => {
        await fake.api.setRoomImage('standup', 'preset-ossidiana');
      });
      await flush();
      expect(layer(container)?.querySelector('img')?.getAttribute('src')).toBe('/images/room-background/ossidiana.webp');
      await act(async () => {
        await fake.api.setRoomImage('standup', null);
      });
      await flush();
      expect(layer(container)).toBeNull();
    });

    it('the global scope ignores what is remembered for rooms', async () => {
      fake.rooms.set('standup', 'preset-lava');
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
      await flush();
      expect(layer(container)).toBeNull();
    });
  });

  describe('dimming floor', () => {
    const loaded = async (container: HTMLElement): Promise<void> => {
      await flush();
      fireEvent.load(container.querySelector('img') as HTMLImageElement);
      await flush();
    };
    const dimOf = (container: HTMLElement): string | undefined => layer(container)?.style.getPropertyValue('--rbg-dim');

    it('raises the dimming over the setting when the picture is too bright for the text of the theme', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
      settingsStore.getState().set('roomBackgroundDim', 0);
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => 0.5} />);
      await loaded(container);
      expect(Number(dimOf(container))).toBeGreaterThan(0.2);
      expect(Number(dimOf(container))).toBeLessThanOrEqual(0.8);
    });

    it('keeps the setting when it is already above what the picture needs', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
      settingsStore.getState().set('roomBackgroundDim', 0.6);
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => 0.02} />);
      await loaded(container);
      expect(dimOf(container)).toBe('0.6');
    });

    it('does not change anything when the picture cannot be measured', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
      settingsStore.getState().set('roomBackgroundDim', 0.1);
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => null} />);
      await loaded(container);
      expect(dimOf(container)).toBe('0.1');
    });

    it('follows the theme: the same picture needs another dimming under the light theme', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
      settingsStore.getState().set('roomBackgroundDim', 0);
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => 0.55} />);
      await loaded(container);
      const underDark = Number(dimOf(container));
      document.documentElement.setAttribute('data-theme', 'light');
      act(() => {
        settingsStore.getState().set('theme', 'light');
      });
      const underLight = Number(dimOf(container));
      document.documentElement.removeAttribute('data-theme');
      expect(underDark).toBeGreaterThan(underLight);
    });

    it('measures again for the next picture', async () => {
      settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
      settingsStore.getState().set('roomBackgroundDim', 0);
      const readings = [0.55, 0.01];
      const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => readings.shift() ?? null} />);
      await loaded(container);
      expect(Number(dimOf(container))).toBeGreaterThan(0);
      act(() => {
        settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
      });
      await loaded(container);
      expect(dimOf(container)).toBe('0');
    });
  });

  it('is not drawn when the operator switched the room background off', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { room_background: false } }) });
    const { container } = render(<RoomBackgroundLayer api={fake.api} roomId="standup" />);
    await flush();
    expect(layer(container)).toBeNull();
    expect(fake.created).toEqual([]);
  });
});
