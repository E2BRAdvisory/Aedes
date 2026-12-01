// P5-T22: the Recording tab.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setRecording } from '../../app/services';
import { fakeRecording } from '../recording/testing';
import { RecordingSettings } from './Recording';
import { featuresOf, loadEnglish, resetSettingsState, seedRoom } from './testing';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
});
afterEach(() => {
  cleanup();
  resetSettingsState();
});

describe('RecordingSettings', () => {
  it('hosts the recording controls when the room and the browser allow recording', () => {
    seedRoom('guest', featuresOf({ recording: true }));
    setRecording(fakeRecording());
    render(<RecordingSettings />);
    expect(screen.getByRole('group', { name: 'Recording' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Record screen' })).toBeTruthy();
    expect(screen.getByText('The recording is made and saved on this device only.')).toBeTruthy();
  });

  it('starts through the engine and follows its state', async () => {
    seedRoom('guest', featuresOf({ recording: true }));
    const rec = fakeRecording();
    setRecording(rec);
    render(<RecordingSettings />);
    await act(async () => {
      screen.getByRole('button', { name: 'Record screen' }).click();
      await Promise.resolve();
    });
    expect(rec.calls).toContain('start:screen');
  });

  it('says so, instead of staying empty, when the server has recording off', () => {
    seedRoom('guest', featuresOf({ recording: false }));
    setRecording(fakeRecording());
    render(<RecordingSettings />);
    expect(screen.queryByRole('group', { name: 'Recording' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Recording is turned off in this room.');
  });

  it('says so when this browser cannot record', () => {
    seedRoom('guest', featuresOf({ recording: true }));
    setRecording(fakeRecording({ available: false }));
    render(<RecordingSettings />);
    expect(screen.getByRole('status').textContent).toBe('This browser cannot record.');
  });
});
