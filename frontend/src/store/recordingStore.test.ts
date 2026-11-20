import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { peersStore } from './peersStore';
import { recordingStore } from './recordingStore';
import { roomStore } from './roomStore';
import { joined, peerInfo, srv } from './testing';

let bus: EventBus;
let unbind: () => void;

beforeEach(() => {
  recordingStore.getState().reset();
  roomStore.getState().resetRoom();
  peersStore.getState().reset();
  bus = createEventBus();
  unbind = bindStores(bus);
});
afterEach(() => {
  unbind();
});

const join = (roomId: string, over = {}): void => {
  bus.emit('room.joined', srv('room.joined', joined(roomId, peerInfo('me'), [], over)));
};
const notice = (p: { active: boolean; text?: string }): void => {
  bus.emit('moderation.recording_notice', srv('moderation.recording_notice', p, { senderId: 'host' }));
};

describe('recordingStore', () => {
  it('keeps only an active notice; blank text means the standard wording', () => {
    const s = recordingStore.getState();
    s.setNotice({ active: true, text: '  ' });
    expect(recordingStore.getState().notice).toEqual({ text: null });
    s.setNotice({ active: true, text: ' Recorded for the minutes ' });
    expect(recordingStore.getState().notice).toEqual({ text: 'Recorded for the minutes' });
    s.setNotice({ active: false, text: 'x' });
    expect(recordingStore.getState().notice).toBeNull();
    s.setNotice({ active: true });
    s.setNotice(undefined);
    expect(recordingStore.getState().notice).toBeNull();
  });
});

describe('recording notice bindings', () => {
  it('moderation.recording_notice sets and clears the room notice', () => {
    notice({ active: true, text: 'Recording for training' });
    expect(recordingStore.getState().notice).toEqual({ text: 'Recording for training' });
    notice({ active: false });
    expect(recordingStore.getState().notice).toBeNull();
  });

  it('room.joined replays the stored notice, also on a resume, and clears a stale one when there is none', () => {
    join('r1', { recordingNotice: { active: true } });
    expect(recordingStore.getState().notice).toEqual({ text: null });
    join('r1', { resumed: true, recordingNotice: { active: true, text: 'still on' } });
    expect(recordingStore.getState().notice).toEqual({ text: 'still on' });
    join('r1', { resumed: true });
    expect(recordingStore.getState().notice).toBeNull();
  });

  it('a notice does not survive a move to another room that has none', () => {
    join('main', { recordingNotice: { active: true } });
    join('main~b1-abcdef012345');
    expect(recordingStore.getState().notice).toBeNull();
  });

  it('leaving the room clears the notice', () => {
    notice({ active: true });
    bus.emit('room.exit', { reason: 'user' });
    expect(recordingStore.getState().notice).toBeNull();
  });

  it('unbinding stops the updates', () => {
    unbind();
    notice({ active: true });
    expect(recordingStore.getState().notice).toBeNull();
    unbind = bindStores(bus);
  });
});
