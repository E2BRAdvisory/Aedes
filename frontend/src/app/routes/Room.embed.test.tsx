// P5-T27: the room page tells a participant that the page embedding it blocks the camera or the microphone.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { installMediaStubs } from '../../features/spatium/testing';
import { bootRig, ROOM, settle } from '../roomTesting';
import { clavisService, embed, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let stubs: { restore: () => void };

async function mountRoom(): Promise<void> {
  const r = bootRig();
  await r.runtime.dispose();
  installRoomRuntime(r.env);
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  cleanup();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: embedded without camera or microphone', () => {
  it('shows the notice inside the Spatium zone, next to a working room', async () => {
    vi.spyOn(embed, 'isFramed').mockReturnValue(true);
    vi.spyOn(embed, 'blockedMedia').mockReturnValue(['camera', 'microphone']);
    await mountRoom();
    const notice = screen.getByText(/blocks the camera and the microphone/);
    expect(screen.getByRole('main', { name: 'Participants' }).contains(notice)).toBe(true);
    expect(screen.getByRole('toolbar', { name: 'Call controls' })).toBeTruthy(); // the room itself is there
  });

  it('shows nothing when the room is not framed', async () => {
    vi.spyOn(embed, 'isFramed').mockReturnValue(false);
    vi.spyOn(embed, 'blockedMedia').mockReturnValue(['camera', 'microphone']);
    await mountRoom();
    expect(screen.queryByText(/blocks the camera/)).toBeNull();
  });
});
