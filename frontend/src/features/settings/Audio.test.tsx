// P5-T22: the Audio tab.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { publishMicLevel, registerNoiseSuppression } from '../../app/services';
import { mediaStore } from '../../store/mediaStore';
import { settingsStore } from '../../store/settingsStore';
import { AudioSettings } from './Audio';
import { installMediaCommands, loadEnglish, resetSettingsState } from './testing';

const dev = (deviceId: string, label: string) => ({ deviceId, label, groupId: 'g', kind: 'audioinput' as const, toJSON: () => ({}) }) as unknown as MediaDeviceInfo;

class FakeAudio {
  static instances: FakeAudio[] = [];
  static sinkFails = false;
  volume = 1;
  currentTime = 0;
  onended: (() => void) | null = null;
  sink: string | null = null;
  paused = false;
  playResult: 'ok' | 'reject' = 'ok';
  constructor(public readonly src: string) {
    FakeAudio.instances.push(this);
  }
  setSinkId = vi.fn((id: string) => {
    if (FakeAudio.sinkFails) return Promise.reject(new Error('gone'));
    this.sink = id;
    return Promise.resolve();
  });
  play = vi.fn(() => (this.playResult === 'ok' ? Promise.resolve() : Promise.reject(new Error('blocked'))));
  pause = vi.fn(() => {
    this.paused = true;
  });
}

const setDevices = (): void => {
  act(() => {
    mediaStore.getState().setDevices({ audioinput: [dev('m1', 'Desk mic'), dev('m2', '')], videoinput: [], audiooutput: [dev('s1', 'Headset'), dev('s2', 'Speakers')] });
  });
};

let media: ReturnType<typeof installMediaCommands>;
beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
  FakeAudio.instances = [];
  FakeAudio.sinkFails = false;
  vi.stubGlobal('Audio', FakeAudio);
  media = installMediaCommands();
  publishMicLevel(0);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  registerNoiseSuppression(null);
  resetSettingsState();
});

describe('AudioSettings: microphone', () => {
  it('noise suppression follows what the engine reports and asks the engine, saving the choice for the next visit', async () => {
    const setEnabled = vi.fn(() => Promise.resolve());
    registerNoiseSuppression({ setEnabled, applyJoinDefault: () => Promise.resolve() });
    const user = userEvent.setup();
    render(<AudioSettings />);
    const sw = screen.getByRole('switch', { name: 'Noise suppression' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await user.click(sw);
    expect(setEnabled).toHaveBeenLastCalledWith(true);
    expect(settingsStore.getState().noiseSuppression).toBe('rnnoise');
    act(() => {
      mediaStore.getState().setEffect('noise', 'rnnoise'); // the engine says it is on the air
    });
    expect(screen.getByRole('switch', { name: 'Noise suppression' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('switch', { name: 'Noise suppression' }));
    expect(setEnabled).toHaveBeenLastCalledWith(false);
    expect(settingsStore.getState().noiseSuppression).toBe('off');
  });

  it('the native fallback counts as on', () => {
    act(() => {
      mediaStore.getState().setEffect('noise', 'native');
    });
    render(<AudioSettings />);
    expect(screen.getByRole('switch', { name: 'Noise suppression' }).getAttribute('aria-checked')).toBe('true');
  });

  it('push to talk is the persisted setting', async () => {
    const user = userEvent.setup();
    render(<AudioSettings />);
    await user.click(screen.getByRole('switch', { name: 'Push to talk' }));
    expect(settingsStore.getState().pushToTalk).toBe(true);
  });

  it('lists the microphones (an unnamed one gets a number) and selects through the media commands', async () => {
    setDevices();
    const user = userEvent.setup();
    render(<AudioSettings />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Microphone' });
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['System default', 'Desk mic', 'Microphone 2']);
    await user.selectOptions(select, 'm1');
    expect(media.selectDevice).toHaveBeenLastCalledWith('mic', 'm1');
    await user.selectOptions(select, '');
    expect(media.selectDevice).toHaveBeenLastCalledWith('mic', null);
  });

  it('a selected device that was unplugged shows as the default instead of an empty select', () => {
    setDevices();
    act(() => {
      mediaStore.getState().select({ mic: 'gone' });
    });
    render(<AudioSettings />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Microphone' }).value).toBe('');
  });

  it('a failing device switch does not throw out of the tab (the engine reports it as a notice)', async () => {
    setDevices();
    media.selectDevice.mockRejectedValue(new Error('busy'));
    const user = userEvent.setup();
    render(<AudioSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Microphone' }), 'm1');
    expect(media.selectDevice).toHaveBeenCalledTimes(1);
  });

  it('no microphone list while the browser lists none', () => {
    render(<AudioSettings />);
    expect(screen.queryByRole('combobox', { name: 'Microphone' })).toBeNull();
  });
});

describe('AudioSettings: pitch bar', () => {
  const live = (on: boolean): void => {
    act(() => {
      mediaStore.getState().setLocalTrack('mic', on ? ({} as MediaStream) : null, on);
    });
  };

  it('is a meter that follows the level of the live microphone', () => {
    live(true);
    render(<AudioSettings />);
    const meter = screen.getByRole('meter', { name: 'Microphone level' });
    expect(meter.getAttribute('aria-valuenow')).toBe('0');
    act(() => {
      publishMicLevel(0.42);
    });
    expect(screen.getByRole('meter', { name: 'Microphone level' }).getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText('Speak to see the bar move.')).toBeTruthy();
  });

  it('stays at zero and says why while the microphone is off', () => {
    live(false);
    publishMicLevel(0.9);
    render(<AudioSettings />);
    expect(screen.getByRole('meter', { name: 'Microphone level' }).getAttribute('aria-valuenow')).toBe('0');
    expect(screen.getByText('Turn the microphone on to see its level.')).toBeTruthy();
  });

  it('stops listening when the tab closes', () => {
    live(true);
    const { unmount } = render(<AudioSettings />);
    unmount();
    expect(() => {
      publishMicLevel(0.3);
    }).not.toThrow();
  });
});

describe('AudioSettings: speaker', () => {
  it('the master volume is a slider of the persisted output volume, in percent', () => {
    settingsStore.getState().set('outputVolume', 0.25);
    render(<AudioSettings />);
    const slider = screen.getByRole('slider', { name: 'Master volume' });
    expect(slider.getAttribute('aria-valuetext')).toBe('25 percent');
    fireEvent.change(slider, { target: { value: '80' } });
    expect(settingsStore.getState().outputVolume).toBeCloseTo(0.8);
    fireEvent.change(screen.getByRole('slider', { name: 'Master volume' }), { target: { value: '0' } });
    expect(settingsStore.getState().outputVolume).toBe(0);
  });

  it('offers the output device only when the browser can route audio, and selects it', async () => {
    setDevices();
    const user = userEvent.setup();
    const { unmount } = render(<AudioSettings />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Speaker' }), 's2');
    expect(media.selectDevice).toHaveBeenLastCalledWith('speaker', 's2');
    unmount();
    media.support.mockReturnValue({ screen: true, speaker: false });
    render(<AudioSettings />);
    expect(screen.queryByRole('combobox', { name: 'Speaker' })).toBeNull();
  });

  it('the test sound plays on the chosen speaker at the master volume', async () => {
    setDevices();
    act(() => {
      mediaStore.getState().select({ speaker: 's2' });
    });
    settingsStore.getState().set('outputVolume', 0.5);
    const user = userEvent.setup();
    render(<AudioSettings />);
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    const audio = FakeAudio.instances[0];
    expect(audio?.src).toBe('/sounds/blip.wav');
    expect(audio?.sink).toBe('s2');
    expect(audio?.volume).toBe(0.5);
    expect(audio?.play).toHaveBeenCalledTimes(1);
  });

  it('a speaker that went away still plays on the default output; a blocked play says so', async () => {
    const user = userEvent.setup();
    render(<AudioSettings />);
    FakeAudio.sinkFails = true;
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    expect(FakeAudio.instances[0]?.setSinkId).toHaveBeenCalledTimes(1);
    expect(FakeAudio.instances[0]?.sink).toBeNull();
    expect(FakeAudio.instances[0]?.play).toHaveBeenCalledTimes(1);
    cleanup();
    vi.stubGlobal(
      'Audio',
      class extends FakeAudio {
        override playResult = 'reject' as const;
      },
    );
    render(<AudioSettings />);
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    expect((await screen.findByRole('status')).textContent).toBe('The test sound could not be played on this speaker.');
  });

  it('closing the tab stops a sound that is still playing', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<AudioSettings />);
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    const audio = FakeAudio.instances[0];
    unmount();
    expect(audio?.pause).toHaveBeenCalled();
  });

  it('playing again replaces the sound that is playing, and the end of the sound frees the button', async () => {
    const user = userEvent.setup();
    render(<AudioSettings />);
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    const first = FakeAudio.instances[0];
    act(() => {
      first?.onended?.();
    });
    await user.click(screen.getByRole('button', { name: 'Play a test sound' }));
    expect(FakeAudio.instances).toHaveLength(2);
    expect(first?.pause).toHaveBeenCalled();
  });
});
