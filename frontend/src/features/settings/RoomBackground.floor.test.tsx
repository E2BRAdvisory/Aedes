import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS } from '../../app/features';
import { resetRoomScopedStores } from '../../store/bindings';
import { settingsStore } from '../../store/settingsStore';
import { RoomBackground } from './RoomBackground';
import { RoomBackgroundLayer } from './RoomBackgroundLayer';
import { dimFloorStore, readRoomPalette, roomDimFloor } from './roomBackgroundState';
import { fakeRoomBackground, type FakeRoomBackground } from './roomBackgroundTesting';

let fake: FakeRoomBackground;
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  fake = fakeRoomBackground();
  settingsStore.getState().resetAll();
  resetRoomScopedStores();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  dimFloorStore.setState({ floor: 0 });
});
afterEach(cleanup);

const hint = (): HTMLElement | null => screen.queryByTestId('dim-floor-hint');

async function mount(luminance: number | null) {
  const view = render(
    <>
      <RoomBackgroundLayer api={fake.api} roomId="standup" measureLuminance={() => luminance} />
      <RoomBackground api={fake.api} roomId="standup" />
    </>,
  );
  await flush();
  const image = view.container.querySelector('img[src^="/images/room-background/"]');
  if (image !== null) fireEvent.load(image);
  await flush();
  return view;
}

describe('the dimming floor and the picker', () => {
  it('the layer applies the larger of the two constraints (secondary 4.5, muted 3)', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
    settingsStore.getState().set('roomBackgroundDim', 0);
    const { container } = await mount(0.2);
    const applied = Number(container.querySelector<HTMLElement>('[data-testid="room-background"]')?.style.getPropertyValue('--rbg-dim'));
    expect(applied).toBe(roomDimFloor(0.2, readRoomPalette()));
    expect(applied).toBeGreaterThan(0);
  });

  it('tells the user, beside the slider, when the picture is darkened above the setting', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
    settingsStore.getState().set('roomBackgroundDim', 0);
    await mount(0.5);
    const floor = Math.round(roomDimFloor(0.5, readRoomPalette()) * 100);
    expect(floor).toBeGreaterThan(0);
    expect(hint()?.textContent).toBe(`This picture is darkened to at least ${String(floor)} percent so that the text on it stays readable.`);
  });

  it('says nothing when the setting is already at or above the floor', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    settingsStore.getState().set('roomBackgroundDim', 0.8);
    await mount(0.5);
    expect(hint()).toBeNull();
  });

  it('says nothing for a picture that is quiet enough, or that could not be measured, or when there is no picture', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    settingsStore.getState().set('roomBackgroundDim', 0);
    const quiet = await mount(0.01);
    expect(hint()).toBeNull();
    quiet.unmount();
    const unknown = await mount(null);
    expect(hint()).toBeNull();
    unknown.unmount();
    settingsStore.getState().set('roomBackgroundImage', null);
    await mount(0.5);
    expect(hint()).toBeNull();
  });

  it('goes away when the user raises the dimming past the floor, and comes back when they lower it', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
    settingsStore.getState().set('roomBackgroundDim', 0);
    await mount(0.5);
    expect(hint()).not.toBeNull();
    act(() => {
      settingsStore.getState().set('roomBackgroundDim', 0.8);
    });
    expect(hint()).toBeNull();
    act(() => {
      settingsStore.getState().set('roomBackgroundDim', 0.05);
    });
    expect(hint()).not.toBeNull();
  });

  it('is cleared when the wallpaper goes away (the room unmounts)', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-calce');
    settingsStore.getState().set('roomBackgroundDim', 0);
    const view = await mount(0.5);
    expect(dimFloorStore.getState().floor).toBeGreaterThan(0);
    view.unmount();
    expect(dimFloorStore.getState().floor).toBe(0);
  });
});
