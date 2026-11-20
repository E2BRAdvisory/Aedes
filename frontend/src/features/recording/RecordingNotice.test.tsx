import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { recordingStore } from '../../store/recordingStore';
import { peerInfo } from '../../store/testing';
import { RecordingNotice } from './RecordingNotice';
import { resetRecordingState } from './testing';

beforeEach(() => {
  resetRecordingState();
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetRecordingState();
});

const recording = (peerId: string, name: string, rec = true) => peerInfo(peerId, { displayName: name, media: { ...peerInfo(peerId).media, rec } });

describe('RecordingNotice', () => {
  it('shows nothing, inside an always-mounted live region, when nobody records', () => {
    const { container } = render(<RecordingNotice />);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    expect(container.querySelector('.ae-recnotice')).toBeNull();
  });

  it('a room notice shows the standard wording, or the sender text as plain text', () => {
    render(<RecordingNotice />);
    act(() => {
      recordingStore.getState().setNotice({ active: true });
    });
    expect(screen.getByRole('status').textContent).toBe('This meeting is being recorded');
    act(() => {
      recordingStore.getState().setNotice({ active: true, text: '<img src=x onerror=alert(1)> recorded for the minutes' });
    });
    expect(screen.getByRole('status').textContent).toBe('<img src=x onerror=alert(1)> recorded for the minutes');
    expect(screen.getByRole('status').querySelector('img')).toBeNull();
    act(() => {
      recordingStore.getState().setNotice({ active: false });
    });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('tells who records when there is no room notice (a guest has none), and counts when several do', () => {
    render(<RecordingNotice />);
    act(() => {
      peersStore.getState().setPeers(peerInfo('me'), [recording('a', 'Ada'), recording('b', 'Bruno', false)]);
    });
    expect(screen.getByRole('status').textContent).toBe('Ada is recording this meeting');
    act(() => {
      peersStore.getState().upsertPeer(recording('b', 'Bruno'));
    });
    expect(screen.getByRole('status').textContent).toBe('2 participants are recording this meeting');
    act(() => {
      peersStore.getState().removePeer('a');
      peersStore.getState().removePeer('b');
    });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('a peer name is rendered as text, never as markup', () => {
    render(<RecordingNotice />);
    act(() => {
      peersStore.getState().setPeers(peerInfo('me'), [recording('a', '<b>Ada</b>')]);
    });
    expect(screen.getByRole('status').textContent).toBe('<b>Ada</b> is recording this meeting');
    expect(screen.getByRole('status').querySelector('b')).toBeNull();
  });

  it('the room notice wins over the list of recorders', () => {
    act(() => {
      peersStore.getState().setPeers(peerInfo('me'), [recording('a', 'Ada')]);
      recordingStore.getState().setNotice({ active: true });
    });
    render(<RecordingNotice />);
    expect(screen.getByRole('status').textContent).toBe('This meeting is being recorded');
  });

  it('the strip is a persistent notice: it has no close control', () => {
    act(() => {
      recordingStore.getState().setNotice({ active: true });
    });
    const { container } = render(<RecordingNotice />);
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
});
