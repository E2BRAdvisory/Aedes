import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { mediaStore } from '../../store/mediaStore';
import { RecordingControls } from './RecordingControls';
import { allowRecording, fakeRecording, resetRecordingState, setRecordingState, type FakeRecording } from './testing';

let api: FakeRecording;
const camera = (on: boolean) => {
  act(() => {
    mediaStore.getState().setLocalTrack('cam', on ? ({} as MediaStream) : null, on);
  });
};

beforeEach(() => {
  resetRecordingState();
  api = fakeRecording();
  allowRecording();
  camera(true);
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetRecordingState();
});

const names = () => screen.getAllByRole('button').map((b) => b.textContent);

describe('RecordingControls: availability', () => {
  it('renders nothing when the browser cannot record', () => {
    api.available = false;
    const { container } = render(<RecordingControls />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when the room turned recording off, or before the server said so', () => {
    allowRecording(false);
    const { container, rerender } = render(<RecordingControls />);
    expect(container.firstChild).toBeNull();
    act(() => {
      resetRecordingState();
    });
    api = fakeRecording();
    rerender(<RecordingControls />);
    expect(container.firstChild).toBeNull();
  });

  it('is inert without wiring (the default facade): nothing is rendered, nothing throws', () => {
    resetRecordingState();
    const { container } = render(<RecordingControls />);
    expect(container.firstChild).toBeNull();
  });
});

describe('RecordingControls: idle', () => {
  it('desktop: record the screen or the camera, with the privacy line', () => {
    render(<RecordingControls />);
    expect(names()).toEqual(['Record screen', 'Record camera']);
    expect(screen.getByText('Everyone in the room is told when you record.')).not.toBeNull();
    expect(screen.getByRole('group', { name: 'Recording' })).not.toBeNull();
  });

  it('each button starts its own source, from the click handler itself', async () => {
    const user = userEvent.setup();
    render(<RecordingControls />);
    await user.click(screen.getByRole('button', { name: 'Record screen' }));
    await user.click(screen.getByRole('button', { name: 'Record camera' }));
    expect(api.calls).toEqual(['start:screen', 'start:camera']);
  });

  it('mobile (no screen): one "Start recording" button for the camera', async () => {
    api.screen = false;
    const user = userEvent.setup();
    render(<RecordingControls />);
    expect(names()).toEqual(['Start recording']);
    await user.click(screen.getByRole('button', { name: 'Start recording' }));
    expect(api.calls).toEqual(['start:camera']);
  });

  it('camera off: the camera option is disabled and the reason is written and linked', () => {
    camera(false);
    render(<RecordingControls />);
    const cam = screen.getByRole<HTMLButtonElement>('button', { name: 'Record camera' });
    expect(cam.disabled).toBe(true);
    const hint = screen.getByText('Turn on your camera to record it.');
    expect(cam.getAttribute('aria-describedby')).toBe(hint.id);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Record screen' }).disabled).toBe(false);
  });

  it('without a screen and with the camera off, the only button is disabled and says why', () => {
    api.screen = false;
    camera(false);
    render(<RecordingControls />);
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start recording' });
    expect(start.disabled).toBe(true);
    expect(start.getAttribute('aria-describedby')).toBe(screen.getByText('Turn on your camera to record it.').id);
  });

  it('a click while the start is pending (a picker is open) is ignored, and the button is busy', async () => {
    let release: () => void = () => undefined;
    api.startGate = new Promise<void>((res) => {
      release = res;
    });
    const user = userEvent.setup();
    render(<RecordingControls />);
    await user.click(screen.getByRole('button', { name: 'Record screen' }));
    const busy = screen.getByRole('button', { name: 'Record screen' });
    expect(busy.getAttribute('aria-busy')).toBe('true');
    await user.click(busy);
    expect(api.calls).toEqual(['start:screen']);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Record screen' }).getAttribute('aria-busy')).toBeNull();
  });
});

describe('RecordingControls: recording', () => {
  it('recording: Pause and Stop, no aria-pressed anywhere, and where the file goes', () => {
    api.snapshot = { state: 'recording', source: 'screen', mode: 'disk', mime: 'video/webm' };
    setRecordingState('recording');
    render(<RecordingControls />);
    expect(names()).toEqual(['Pause recording', 'Stop recording']);
    expect(document.querySelector('[aria-pressed]')).toBeNull();
    expect(screen.getByText('The file is saved on this device while you record.')).not.toBeNull();
  });

  it('the download mode says the file arrives at the end', () => {
    api.snapshot = { state: 'recording', source: 'camera', mode: 'download', mime: 'video/mp4' };
    setRecordingState('recording');
    render(<RecordingControls />);
    expect(screen.getByText('The file downloads when you stop.')).not.toBeNull();
  });

  it('pause, resume and stop call the engine; the pause button keeps its DOM node (and the focus) across the states', async () => {
    const user = userEvent.setup();
    setRecordingState('recording');
    render(<RecordingControls />);
    const pause = screen.getByRole('button', { name: 'Pause recording' });
    pause.focus();
    await user.click(pause);
    setRecordingState('paused');
    const resume = screen.getByRole('button', { name: 'Resume recording' });
    expect(resume).toBe(pause);
    expect(document.activeElement).toBe(resume);
    await user.click(resume);
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    expect(api.calls).toEqual(['pause', 'resume', 'stop']);
  });

  it('saving: one busy button, nothing else to press', () => {
    setRecordingState('stopping');
    render(<RecordingControls />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-busy'))).toContain('true');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pause recording' }).disabled).toBe(true);
    expect(screen.getByText('Saving the recording')).not.toBeNull();
  });

  it('keyboard: Enter and Space on the focused button act', async () => {
    const user = userEvent.setup();
    render(<RecordingControls />);
    await user.tab();
    expect(document.activeElement?.textContent).toBe('Record screen');
    await user.keyboard('{Enter}');
    await user.tab();
    await user.keyboard(' ');
    expect(api.calls).toEqual(['start:screen', 'start:camera']);
  });
});
