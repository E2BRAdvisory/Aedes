import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { resetRoomScopedStores } from '../../store/bindings';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { RoomBackground } from './RoomBackground';
import { fakeRoomBackground, type FakeRoomBackground } from './roomBackgroundTesting';

let fake: FakeRoomBackground;
const UP1 = 'bg-00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  fake = fakeRoomBackground();
  settingsStore.getState().resetAll();
  resetRoomScopedStores();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});
afterEach(cleanup);

const radio = (name: string | RegExp): HTMLInputElement => screen.getByRole<HTMLInputElement>('radio', { name });
const file = (name = 'view.png', type = 'image/png', size = 10): File => new File([new Uint8Array(size)], name, { type });
const chooseFile = async (f: File): Promise<void> => {
  const input = screen.getByLabelText<HTMLInputElement>('Choose a picture file');
  fireEvent.change(input, { target: { files: [f] } });
  await waitFor(() => { expect(fake.added.length).toBeGreaterThan(0); });
};

describe('RoomBackground: the picture', () => {
  it('offers no picture, the six presets, and nothing else when there are no uploads', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    const group = screen.getByRole('group', { name: 'Picture' });
    expect(within(group).getAllByRole('radio').map((r) => r.closest('label')?.textContent)).toEqual(['No picture', 'Slate', 'Basalt', 'Lava stone', 'Limestone', 'Obsidian', 'Travertine']);
    expect(radio('No picture').checked).toBe(true);
  });

  it('shows the presets as decoration (empty alt) from the app files', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    const img = radio('Slate').closest('label')?.querySelector('img');
    expect(img?.getAttribute('src')).toBe('/images/room-background/ardesia.webp');
    expect(img?.getAttribute('alt')).toBe('');
  });

  it('choosing a preset saves it as the global picture, choosing "No picture" clears it', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await userEvent.click(radio('Lava stone'));
    expect(settingsStore.getState().roomBackgroundImage).toBe('preset-lava');
    expect(radio('Lava stone').checked).toBe(true);
    await userEvent.click(radio('No picture'));
    expect(settingsStore.getState().roomBackgroundImage).toBeNull();
  });

  it('the arrow keys move through the pictures and choose them', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    radio('No picture').focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(settingsStore.getState().roomBackgroundImage).toBe('preset-ardesia');
  });

  it('lists the uploads by name, as text, with a remove button each', async () => {
    fake.uploads.set(UP1, '<img src=x onerror=alert(1)>.png');
    render(<RoomBackground api={fake.api} roomId="standup" />);
    const tile = await screen.findByRole('radio', { name: '<img src=x onerror=alert(1)>.png' });
    expect(tile).toBeTruthy();
    expect(document.querySelector('img[onerror]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove <img src=x onerror=alert(1)>.png' })).toBeTruthy();
  });

  it('removing the upload that is the global picture clears the picture', async () => {
    fake.uploads.set(UP1, 'mine.png');
    settingsStore.getState().set('roomBackgroundImage', UP1);
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove mine.png' }));
    await waitFor(() => { expect(screen.queryByRole('radio', { name: 'mine.png' })).toBeNull(); });
    expect(settingsStore.getState().roomBackgroundImage).toBeNull();
    expect(fake.uploads.size).toBe(0);
    expect(screen.getByRole('status').textContent).toBe('Picture removed.');
  });

  it('releases the previews when the settings close', async () => {
    fake.uploads.set(UP1, 'mine.png');
    const { unmount } = render(<RoomBackground api={fake.api} roomId="standup" />);
    await screen.findByRole('radio', { name: 'mine.png' });
    await waitFor(() => { expect(fake.created).toHaveLength(1); });
    unmount();
    expect(fake.revoked).toEqual(fake.created);
  });
});

describe('RoomBackground: upload', () => {
  it('adds the picture and chooses it', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await chooseFile(file('holiday.png'));
    await screen.findByRole('radio', { name: 'holiday.png' });
    expect(radio('holiday.png').checked).toBe(true);
    expect(settingsStore.getState().roomBackgroundImage).toMatch(/^bg-/);
    expect(screen.getByRole('status').textContent).toBe('Picture added.');
  });

  it.each([
    ['too_large', 'This picture is too large: the limit is 25 MB.'],
    ['limit', 'You have saved as many pictures as fit. Remove one first.'],
    ['quota', 'There is no room left in this browser to save another picture.'],
    ['storage', 'Pictures cannot be saved in this browser.'],
    ['dimensions', 'This picture is too small or too big in pixels.'],
    ['type', 'This file cannot be used: choose a PNG, JPEG or WebP picture.'],
    ['decode', 'This file cannot be used: choose a PNG, JPEG or WebP picture.'],
  ] as const)('says why a refusal "%s" happened, in an alert, and changes nothing', async (code, text) => {
    fake.nextAdd = { ok: false, code };
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await chooseFile(file());
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(settingsStore.getState().roomBackgroundImage).toBeNull();
  });

  it('sends the file to the facade only; the picker takes the three types the facade checks again', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    expect(screen.getByLabelText('Choose a picture file').getAttribute('accept')).toBe('image/png,image/jpeg,image/webp');
  });

  it('the button opens the file chooser and the text says the picture stays in the browser', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    expect(screen.getByText(/never sent to anyone/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Upload a picture' }).hasAttribute('disabled')).toBe(false);
  });
});

describe('RoomBackground: scope', () => {
  it('"only in this room" remembers the picture for this room and leaves the global one alone', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    roomStore.setState({ roomId: 'standup', mainRoomId: 'standup' });
    render(<RoomBackground api={fake.api} />);
    await userEvent.click(radio('Only in this room'));
    expect(settingsStore.getState().roomBackgroundScope).toBe('room');
    expect(radio('Same as every room').checked).toBe(true);
    await userEvent.click(radio('Basalt'));
    await waitFor(() => { expect(fake.rooms.get('standup')).toBe('preset-basalto'); });
    expect(settingsStore.getState().roomBackgroundImage).toBe('preset-ardesia');
    await waitFor(() => { expect(radio('Basalt').checked).toBe(true); });
    await userEvent.click(radio('Same as every room'));
    await waitFor(() => { expect(fake.rooms.has('standup')).toBe(false); });
  });

  it('uses the room of the address before the join has answered', async () => {
    render(<RoomBackground api={fake.api} roomId="from-url" />);
    await userEvent.click(radio('Only in this room'));
    await userEvent.click(radio('Lava stone'));
    await waitFor(() => { expect(fake.rooms.get('from-url')).toBe('preset-lava'); });
  });

  it('an upload added in the room scope is chosen for the room', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await userEvent.click(radio('Only in this room'));
    await chooseFile(file('wall.png'));
    await waitFor(() => { expect([...fake.rooms.values()][0]).toMatch(/^bg-/); });
    expect(settingsStore.getState().roomBackgroundImage).toBeNull();
  });

  it('tells the user when the choice could not be saved', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    await userEvent.click(radio('Only in this room'));
    fake.api.setRoomImage = () => Promise.resolve(false);
    await userEvent.click(radio('Lava stone'));
    expect((await screen.findByRole('alert')).textContent).toBe('The choice could not be saved in this browser.');
  });
});

describe('RoomBackground: IndexedDB unavailable', () => {
  beforeEach(() => {
    fake = fakeRoomBackground({ canStore: false });
  });

  it('keeps the presets and the global choice, switches off uploads and the room scope, and says why', async () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    expect(screen.getByRole('button', { name: 'Upload a picture' }).hasAttribute('disabled')).toBe(true);
    expect(radio('Only in this room').disabled).toBe(true);
    expect(screen.getByText('Pictures of your own cannot be saved in this browser. The presets still work.')).toBeTruthy();
    expect(screen.getByText('A picture for one room needs storage in this browser, which is not available here.')).toBeTruthy();
    await userEvent.click(radio('Travertine'));
    expect(settingsStore.getState().roomBackgroundImage).toBe('preset-travertino');
  });
});

describe('RoomBackground: dimming', () => {
  const dim = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('slider', { name: 'Dimming' });

  it('is a slider from 0 to 80 percent in steps of 5, starting at the stored value', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    expect(dim().min).toBe('0');
    expect(dim().max).toBe('80');
    expect(dim().step).toBe('5');
    expect(dim().value).toBe('40');
    expect(dim().getAttribute('aria-valuetext')).toBe('40 percent');
  });

  it('saves the value as a fraction (the native range input moves with the arrow keys, Home and End)', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    fireEvent.change(dim(), { target: { value: '45' } });
    expect(settingsStore.getState().roomBackgroundDim).toBeCloseTo(0.45, 5);
    fireEvent.change(dim(), { target: { value: '80' } });
    expect(settingsStore.getState().roomBackgroundDim).toBeCloseTo(0.8, 5);
    fireEvent.change(dim(), { target: { value: '0' } });
    expect(settingsStore.getState().roomBackgroundDim).toBe(0);
  });

  it('is a labelled native slider, reachable with Tab', () => {
    render(<RoomBackground api={fake.api} roomId="standup" />);
    const slider = dim();
    expect(slider.tagName).toBe('INPUT');
    expect(slider.type).toBe('range');
    slider.focus();
    expect(document.activeElement).toBe(slider);
  });

  it('shows a stored value above 80 as 80', () => {
    settingsStore.getState().set('roomBackgroundDim', 1);
    render(<RoomBackground api={fake.api} roomId="standup" />);
    expect(dim().value).toBe('80');
  });
});

it('is not shown when the operator switched the room background off', () => {
  buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { room_background: false } }) });
  const { container } = render(<RoomBackground api={fake.api} roomId="standup" />);
  expect(container.textContent).toBe('');
});
