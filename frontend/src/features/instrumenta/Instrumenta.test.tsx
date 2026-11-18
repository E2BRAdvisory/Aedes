import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nullMediaCommands, nullRoomCommands, services, setRoomSession, type MediaCommands, type MediaSupport, type RoomCommands } from '../../app/services';
import { initI18n, resetI18n } from '../../i18n';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { Dock, MoreMenu, ScreenButton, type MoreMenuSlot } from './index';

const stream = (): MediaStream => ({ id: 's', getTracks: () => [] }) as unknown as MediaStream;
const dev = (deviceId: string, label: string) => ({ deviceId, label, groupId: 'g' });

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: () => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = () => {
      rej(new Error('failed'));
    };
  });
  return { promise, resolve, reject };
}

type Mocked<T> = { [K in keyof T]: ReturnType<typeof vi.fn> };
let media: Mocked<MediaCommands>;
let room: Mocked<RoomCommands>;
let support: MediaSupport;

beforeEach(() => {
  support = { screen: true, speaker: true };
  media = {
    support: vi.fn(() => support),
    setMicEnabled: vi.fn(() => Promise.resolve()),
    startCam: vi.fn(() => Promise.resolve()),
    stopCam: vi.fn(() => Promise.resolve()),
    startScreen: vi.fn(() => Promise.resolve()),
    stopScreen: vi.fn(() => Promise.resolve()),
    selectDevice: vi.fn(() => Promise.resolve()),
    swapCamera: vi.fn(() => Promise.resolve()),
  };
  room = { raiseHand: vi.fn(() => Promise.resolve()), leave: vi.fn() };
  services.media = media as unknown as MediaCommands;
  services.room = room as unknown as RoomCommands;
  mediaStore.getState().reset();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me'), []);
  uiStore.getState().resetRoom();
  roomStore.setState({ serverInfo: null });
});
afterEach(() => {
  cleanup();
  services.media = nullMediaCommands;
  services.room = nullRoomCommands;
  setRoomSession(null);
  vi.restoreAllMocks();
});

const micOn = () => {
  act(() => {
    mediaStore.getState().setLocalTrack('mic', stream(), true);
  });
};
const camOn = () => {
  act(() => {
    mediaStore.getState().setLocalTrack('cam', stream(), true);
  });
};
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

describe('Dock structure and keyboard', () => {
  it('is a labelled toolbar with a single tab stop', () => {
    render(<Dock />);
    const bar = screen.getByRole('toolbar', { name: 'Call controls' });
    expect(bar.getAttribute('aria-orientation')).toBe('horizontal');
    const stops = within(bar).getAllByRole('button').filter((b) => b.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(within(bar).getAllByRole('button')[0]);
  });

  it('moves focus with the arrows (wrapping), Home and End, and the roving stop follows the focus', async () => {
    const user = userEvent.setup();
    render(<Dock />);
    const bar = screen.getByRole('toolbar');
    const items = () => Array.from(bar.querySelectorAll<HTMLElement>('[data-dock-item]'));
    const first = items()[0] as HTMLElement;
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(items()[1]);
    expect(items()[1]?.tabIndex).toBe(0);
    expect(first.tabIndex).toBe(-1);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(items().at(-1));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(first);
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(items().at(-1));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(first);
  });

  it('mirrors the arrows in a right-to-left language', async () => {
    await initI18n({ supported: ['en', 'ar'], storage: null, search: '', languages: ['ar'], root: null, loader: () => Promise.resolve({}) });
    const user = userEvent.setup();
    render(<Dock />);
    try {
      const items = Array.from(screen.getByRole('toolbar').querySelectorAll<HTMLElement>('[data-dock-item]'));
      items[0]?.focus();
      await user.keyboard('{ArrowLeft}');
      expect(document.activeElement).toBe(items[1]);
      await user.keyboard('{ArrowRight}');
      expect(document.activeElement).toBe(items[0]);
    } finally {
      cleanup();
      resetI18n();
    }
  });

  it('does not steal arrows typed inside an open menu', async () => {
    const user = userEvent.setup();
    mediaStore.getState().setDevices({ audioinput: [dev('a', 'Mic A'), dev('b', 'Mic B')], videoinput: [], audiooutput: [] });
    render(<Dock />);
    await user.click(screen.getByRole('button', { name: 'Choose audio devices' }));
    const menu = screen.getByRole('menu');
    const before = within(menu).getAllByRole('menuitemcheckbox');
    await user.keyboard('{ArrowDown}');
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(before.length).toBe(3);
  });

  it('keeps the markup free of style attributes and works with the unwired default commands', () => {
    services.media = nullMediaCommands;
    services.room = nullRoomCommands;
    const { container } = render(<Dock />);
    expect(container.querySelector('[style]')).toBeNull();
    expect(screen.queryByTestId('dock-screen')).toBeNull();
    fireEvent.click(screen.getByTestId('dock-mic'));
  });

  it('hides a button whose flag is false, and the More button when nothing is left for it', () => {
    render(<Dock buttons={{ mic: false, cam: false, hand: false, leave: false, more: false }} />);
    expect(screen.queryByTestId('dock-mic')).toBeNull();
    expect(screen.queryByTestId('dock-cam')).toBeNull();
    expect(screen.queryByTestId('dock-hand')).toBeNull();
    expect(screen.queryByTestId('dock-leave')).toBeNull();
    expect(screen.queryByTestId('dock-more')).toBeNull();
    expect(screen.getByTestId('dock-screen')).toBeTruthy();
  });

  it('does not re-render for audio level updates', () => {
    const onRender = vi.fn();
    render(
      <Profiler id="dock" onRender={onRender}>
        <Dock />
      </Profiler>,
    );
    act(() => {
      peersStore.getState().upsertPeer(peerInfo('p1'));
    });
    const baseline = onRender.mock.calls.length;
    act(() => {
      for (let i = 0; i < 20; i += 1) {
        peersStore.getState().setSpeaking('p1', i % 2 === 0, i / 20);
        peersStore.getState().setSpeaking('me', i % 2 === 0, i / 20);
      }
    });
    expect(onRender.mock.calls.length).toBe(baseline);
  });

  it('moves screen, hand and swap into More on a narrow viewport and keeps them working there', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 230, height: 64, x: 0, y: 0, top: 0, left: 0, right: 230, bottom: 64, toJSON: () => ({}) }));
    mediaStore.getState().setDevices({ audioinput: [], videoinput: [dev('a', 'Front'), dev('b', 'Back')], audiooutput: [] });
    const user = userEvent.setup();
    render(<Dock />);
    expect(screen.queryByTestId('dock-screen')).toBeNull();
    expect(screen.queryByTestId('dock-hand')).toBeNull();
    expect(screen.queryByTestId('dock-swap')).toBeNull();
    await user.click(screen.getByTestId('dock-more'));
    expect(screen.getByRole('menuitem', { name: 'Share screen' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Switch camera' })).toBeTruthy();
    await user.click(screen.getByRole('menuitem', { name: 'Raise hand' }));
    expect(room.raiseHand).toHaveBeenCalledWith(true);
  });
});

describe('MicButton', () => {
  it('shows muted state with icon, action label and the danger tone, never aria-pressed', () => {
    render(<Dock />);
    const mic = screen.getByTestId('dock-mic');
    expect(mic.getAttribute('aria-label')).toBe('Unmute microphone');
    expect(mic.getAttribute('aria-label')).toBe('Unmute microphone');
    expect(mic.classList.contains('ae-button--tone-danger')).toBe(true);
    expect(mic.hasAttribute('aria-pressed')).toBe(false);
    micOn();
    expect(mic.getAttribute('aria-label')).toBe('Mute microphone');
    expect(mic.getAttribute('aria-label')).toBe('Mute microphone');
    expect(mic.classList.contains('ae-button--tone-danger')).toBe(false);
  });

  it('flips optimistically, then shows the store state: a failure goes back to the real state', async () => {
    micOn();
    const d = deferred();
    media.setMicEnabled.mockReturnValueOnce(d.promise);
    render(<Dock />);
    const mic = screen.getByTestId('dock-mic');
    fireEvent.click(mic);
    expect(media.setMicEnabled).toHaveBeenCalledWith(false);
    expect(mic.getAttribute('aria-label')).toBe('Unmute microphone'); // optimistic: muted
    expect(mic.getAttribute('aria-busy')).toBe('true');
    d.reject();
    await flush();
    expect(mic.getAttribute('aria-label')).toBe('Mute microphone'); // store still says live
    expect(mic.getAttribute('aria-busy')).toBeNull();
  });

  it('a rapid double click starts one command; the next click works once it settled', async () => {
    micOn();
    const d = deferred();
    media.setMicEnabled.mockReturnValueOnce(d.promise);
    render(<Dock />);
    const mic = screen.getByTestId('dock-mic');
    fireEvent.click(mic);
    fireEvent.click(mic);
    expect(media.setMicEnabled).toHaveBeenCalledTimes(1);
    d.resolve();
    await flush();
    fireEvent.click(mic);
    expect(media.setMicEnabled).toHaveBeenCalledTimes(2);
  });

  it('survives a command that throws synchronously', async () => {
    micOn();
    media.setMicEnabled.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    render(<Dock />);
    const mic = screen.getByTestId('dock-mic');
    fireEvent.click(mic);
    await flush();
    expect(mic.getAttribute('aria-label')).toBe('Mute microphone');
    fireEvent.click(mic);
    expect(media.setMicEnabled).toHaveBeenCalledTimes(2);
  });
});

describe('CamButton and swap camera', () => {
  it('starts and stops the camera, danger tone while it is off', async () => {
    render(<Dock />);
    const cam = screen.getByTestId('dock-cam');
    expect(cam.getAttribute('aria-label')).toBe('Turn on camera');
    expect(cam.getAttribute('aria-label')).toBe('Turn on camera');
    expect(cam.classList.contains('ae-button--tone-danger')).toBe(true);
    fireEvent.click(cam);
    expect(media.startCam).toHaveBeenCalledTimes(1);
    await flush();
    camOn();
    expect(cam.getAttribute('aria-label')).toBe('Turn off camera');
    expect(cam.classList.contains('ae-button--tone-danger')).toBe(false);
    fireEvent.click(cam);
    expect(media.stopCam).toHaveBeenCalledTimes(1);
  });

  it('a failed start leaves the camera shown as off', async () => {
    const d = deferred();
    media.startCam.mockReturnValueOnce(d.promise);
    render(<Dock />);
    const cam = screen.getByTestId('dock-cam');
    fireEvent.click(cam);
    expect(cam.getAttribute('aria-label')).toBe('Turn off camera'); // optimistic: on
    d.reject();
    await flush();
    expect(cam.getAttribute('aria-label')).toBe('Turn on camera');
  });

  it('swap is hidden with one camera and while recording, disabled while the camera is off, and calls the command', () => {
    render(<Dock />);
    expect(screen.queryByTestId('dock-swap')).toBeNull();
    act(() => {
      mediaStore.getState().setDevices({ audioinput: [], videoinput: [dev('a', 'Front'), dev('b', 'Back')], audiooutput: [] });
    });
    const swap = screen.getByTestId('dock-swap');
    expect((swap as HTMLButtonElement).disabled).toBe(true);
    camOn();
    expect((swap as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(swap);
    expect(media.swapCamera).toHaveBeenCalledTimes(1);
    act(() => {
      mediaStore.getState().setRecording('recording', 1, 'video/webm');
    });
    expect(screen.queryByTestId('dock-swap')).toBeNull();
  });
});

describe('toggle naming rule', () => {
  it('no dock toggle carries aria-pressed (the name is the action)', () => {
    render(<Dock />);
    for (const id of ['dock-mic', 'dock-cam', 'dock-screen', 'dock-hand']) expect(screen.getByTestId(id).hasAttribute('aria-pressed')).toBe(false);
  });
});

describe('ScreenButton', () => {
  it('renders nothing on its own when the browser has no getDisplayMedia', () => {
    support = { screen: false, speaker: false };
    const { container } = render(<ScreenButton />);
    expect(container.firstChild).toBeNull();
  });

  it('is absent where getDisplayMedia is not supported', () => {
    support = { screen: false, speaker: false };
    render(<Dock />);
    expect(screen.queryByTestId('dock-screen')).toBeNull();
  });

  it('calls startScreen synchronously inside the click, with nothing awaited before it', () => {
    const d = deferred();
    media.startScreen.mockReturnValueOnce(d.promise);
    render(<Dock />);
    const button = screen.getByTestId('dock-screen');
    fireEvent.click(button);
    // fireEvent returns synchronously: an await before the call would leave it uncalled here.
    expect(media.startScreen).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-label')).toBe('Share screen'); // no optimistic "sharing" while the picker is open
  });

  it('shows the sharing state (active tone, pressed, stop label) and stops on the next click', () => {
    act(() => {
      mediaStore.getState().setLocalTrack('screen', stream(), true);
    });
    render(<Dock />);
    const button = screen.getByTestId('dock-screen');
    expect(button.getAttribute('aria-label')).toBe('Stop sharing screen');
    expect(button.getAttribute('aria-label')).toBe('Stop sharing screen');
    expect(button.classList.contains('ae-button--tone-active')).toBe(true);
    expect(button.classList.contains('ae-button--tone-danger')).toBe(false);
    fireEvent.click(button);
    expect(media.stopScreen).toHaveBeenCalledTimes(1);
    expect(media.startScreen).not.toHaveBeenCalled();
  });

  it('a cancelled capture keeps the button idle and clickable again', async () => {
    const d = deferred();
    media.startScreen.mockReturnValueOnce(d.promise);
    render(<Dock />);
    const button = screen.getByTestId('dock-screen');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(media.startScreen).toHaveBeenCalledTimes(1);
    d.reject();
    await flush();
    expect(button.getAttribute('aria-label')).toBe('Share screen');
    fireEvent.click(button);
    expect(media.startScreen).toHaveBeenCalledTimes(2);
  });
});

describe('HandButton', () => {
  it('reads the hand from the peers store and raises or lowers it', async () => {
    render(<Dock />);
    const hand = screen.getByTestId('dock-hand');
    expect(hand.getAttribute('aria-label')).toBe('Raise hand');
    expect(hand.getAttribute('aria-label')).toBe('Raise hand');
    fireEvent.click(hand);
    expect(room.raiseHand).toHaveBeenLastCalledWith(true);
    expect(hand.getAttribute('aria-label')).toBe('Lower hand');
    await flush(); // the engine did not publish: the real state comes back
    expect(hand.getAttribute('aria-label')).toBe('Raise hand');
    act(() => {
      peersStore.getState().applyChanges('me', { media: { hand: true } }); // the server echo of peer.status
    });
    expect(hand.getAttribute('aria-label')).toBe('Lower hand');
    expect(hand.getAttribute('aria-label')).toBe('Lower hand');
    fireEvent.click(hand);
    expect(room.raiseHand).toHaveBeenLastCalledWith(false);
  });
});

describe('DeviceMenu', () => {
  const devices = () => {
    act(() => {
      mediaStore.getState().setDevices({
        audioinput: [dev('m1', 'Desk <b>mic</b>'), dev('m2', '')],
        videoinput: [dev('c1', 'Front cam')],
        audiooutput: [dev('s1', 'Speakers')],
      });
    });
  };

  it('is hidden while there are no devices', () => {
    render(<Dock />);
    expect(screen.queryByTestId('dock-mic-menu')).toBeNull();
    expect(screen.queryByTestId('dock-cam-menu')).toBeNull();
  });

  it('lists microphones and speakers, renders labels as text, marks the selection and selects on click', async () => {
    devices();
    act(() => {
      mediaStore.getState().select({ mic: 'm1' });
    });
    const user = userEvent.setup();
    render(<Dock />);
    await user.click(screen.getByTestId('dock-mic-menu'));
    const menu = screen.getByRole('menu', { name: 'Choose audio devices' });
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Desk <b>mic</b>' }).getAttribute('aria-checked')).toBe('true');
    expect(menu.querySelector('b')).toBeNull();
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Microphone 2' })).toBeTruthy();
    expect(within(menu).getByRole('group', { name: 'Speaker' })).toBeTruthy();
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: 'Speakers' }));
    expect(media.selectDevice).toHaveBeenCalledWith('speaker', 's1');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('omits the speaker section where setSinkId is unsupported, and the system default row selects null', async () => {
    support = { screen: true, speaker: false };
    devices();
    act(() => {
      mediaStore.getState().select({ mic: 'm1' });
    });
    const user = userEvent.setup();
    render(<Dock />);
    await user.click(screen.getByTestId('dock-mic-menu'));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('group', { name: 'Speaker' })).toBeNull();
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: 'System default' }));
    expect(media.selectDevice).toHaveBeenCalledWith('mic', null);
  });

  it('camera menu selects a camera and a rejected selection does not throw', async () => {
    devices();
    media.selectDevice.mockRejectedValueOnce(new Error('busy'));
    const user = userEvent.setup();
    render(<Dock />);
    await user.click(screen.getByTestId('dock-cam-menu'));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Front cam' }));
    await flush();
    expect(media.selectDevice).toHaveBeenCalledWith('cam', 'c1');
  });
});

describe('MoreMenu slots', () => {
  const slots = (): MoreMenuSlot[] => [
    { id: 'whiteboard', label: 'Whiteboard', feature: 'whiteboard', onSelect: vi.fn() },
    { id: 'polls', label: 'Polls', feature: 'polls', onSelect: vi.fn() },
    { id: 'settings', label: 'Settings', onSelect: vi.fn() },
    { id: 'hide', label: 'Hide me', pressed: false, onSelect: vi.fn() },
    { id: 'hostonly', label: 'Host tools', visible: false, onSelect: vi.fn() },
  ];
  const welcome = (features: Record<string, unknown>) => {
    roomStore.setState({ serverInfo: { features, limits: {}, server: {}, identity: {} } as never });
  };

  it('shows only what the flags, the server features and the owner allow, and runs the selection', async () => {
    welcome({ whiteboard: true, polls: false });
    const list = slots();
    const user = userEvent.setup();
    render(<MoreMenu slots={list} flags={{ settings: false }} />);
    await user.click(screen.getByTestId('dock-more'));
    const names = Array.from(screen.getByRole('menu').querySelectorAll('[role^="menuitem"]')).map((e) => e.textContent);
    expect(names).toEqual(['Whiteboard', 'Hide me']);
    await user.click(screen.getByRole('menuitem', { name: 'Whiteboard' }));
    expect(list[0]?.onSelect).toHaveBeenCalledTimes(1);
  });

  it('hides feature-gated slots until the welcome arrives and renders nothing when empty', () => {
    const { container } = render(<MoreMenu slots={[{ id: 'whiteboard', label: 'Whiteboard', feature: 'whiteboard', onSelect: () => undefined }]} />);
    expect(container.querySelector('[data-testid="dock-more"]')).toBeNull();
    act(() => {
      welcome({ whiteboard: true });
    });
    expect(container.querySelector('[data-testid="dock-more"]')).not.toBeNull();
  });

  it('a Dock built with slots opens them from More', async () => {
    const list: MoreMenuSlot[] = [{ id: 'settings', label: 'Settings', onSelect: vi.fn() }];
    const user = userEvent.setup();
    render(<Dock slots={list} />);
    await user.click(screen.getByTestId('dock-more'));
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(list[0]?.onSelect).toHaveBeenCalled();
  });
});

describe('LeaveButton', () => {
  it('leaves at once by default: engine leave, then onLeft', () => {
    const onLeft = vi.fn();
    render(<Dock onLeft={onLeft} />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave room' }));
    expect(room.leave).toHaveBeenCalledTimes(1);
    expect(onLeft).toHaveBeenCalledTimes(1);
  });

  it('asks first when confirmation is on, and cancel keeps the room', async () => {
    const onLeft = vi.fn();
    const user = userEvent.setup();
    render(<Dock onLeft={onLeft} confirmLeave />);
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    const dialog = screen.getByRole('alertdialog');
    expect(room.leave).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(room.leave).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Leave' }));
    expect(room.leave).toHaveBeenCalledTimes(1);
    expect(onLeft).toHaveBeenCalledTimes(1);
  });

  it('offers leave for all to hosts: confirmed, runs the host action, then leaves', async () => {
    const order: string[] = [];
    const onLeaveForAll = vi.fn(() => {
      order.push('all');
      return Promise.resolve();
    });
    room.leave.mockImplementation(() => order.push('leave'));
    const user = userEvent.setup();
    render(<Dock onLeaveForAll={onLeaveForAll} />);
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    await user.click(screen.getByRole('menuitem', { name: 'End for everyone' }));
    expect(onLeaveForAll).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'End for everyone' }));
    await flush();
    expect(order).toEqual(['all', 'leave']);
  });

  it('plain Leave from the host menu leaves without the host action', async () => {
    const onLeaveForAll = vi.fn();
    const user = userEvent.setup();
    render(<Dock onLeaveForAll={onLeaveForAll} />);
    await user.click(screen.getByRole('button', { name: 'Leave room' }));
    await user.click(screen.getByRole('menuitem', { name: 'Leave' }));
    expect(room.leave).toHaveBeenCalledTimes(1);
    expect(onLeaveForAll).not.toHaveBeenCalled();
  });
});

describe('dock metrics', () => {
  const widthOf = (w: number) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: w, height: 64, x: 0, y: 0, top: 0, left: 0, right: w, bottom: 64, toJSON: () => ({}) }));

  it('collapses the secondary controls later or earlier as the real control size changes', () => {
    widthOf(420);
    const sheet = document.createElement('style');
    document.head.append(sheet);
    try {
      sheet.textContent = ':root { --ae-control-md: 36px; }';
      const { unmount } = render(<Dock />);
      expect(screen.queryByTestId('dock-hand')).not.toBeNull(); // fits at the desktop size
      unmount();
      sheet.textContent = ':root { --ae-control-md: 64px; }'; // a much larger (touch) control size
      render(<Dock />);
      expect(screen.queryByTestId('dock-hand')).toBeNull();
      expect(screen.getByTestId('dock-more')).toBeTruthy();
    } finally {
      sheet.remove();
    }
  });

  it('gives the device chevrons the coarse-pointer target through the stylesheet rule', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(`${import.meta.dirname}/Instrumenta.css`, 'utf8');
    expect(css).toMatch(/@media \(pointer: coarse\)\s*{\s*\.ins-dock \.ae-button--icon\.ae-button--sm\s*{[^}]*var\(--ae-control-md\)/);
  });
});
