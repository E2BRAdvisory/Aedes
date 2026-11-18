import { afterEach, describe, expect, it } from 'vitest';

import { EventBus } from '../core/events/EventBus';
import type { TransferInfo } from '../core/webrtc/FileTransfer';
import { bindStores, resetRoomScopedStores } from './bindings';
import { selectPendingOfferCount, selectTransferIds, transferStore } from './transferStore';

const info = (id: string, over: Partial<TransferInfo> = {}): TransferInfo => ({
  id,
  peerId: 'p',
  direction: 'receive',
  name: id,
  size: 10,
  bytes: 0,
  speed: 0,
  status: 'offered',
  executable: false,
  private: false,
  via: 'channel',
  saveMode: null,
  canSave: false,
  saved: false,
  verified: null,
  reason: null,
  createdAt: 1,
  ...over,
});

afterEach(() => {
  transferStore.getState().reset();
});

describe('transferStore', () => {
  it('upserts, removes, orders newest first and counts the offers waiting for the user', () => {
    const s = transferStore.getState();
    s.upsert(info('a', { createdAt: 1 }));
    s.upsert(info('b', { createdAt: 3, direction: 'send' }));
    s.upsert(info('c', { createdAt: 2, status: 'transferring' }));
    expect(selectTransferIds(transferStore.getState())).toEqual(['b', 'c', 'a']);
    expect(selectPendingOfferCount(transferStore.getState())).toBe(1);
    s.upsert(info('a', { createdAt: 1, status: 'completed' }));
    expect(selectPendingOfferCount(transferStore.getState())).toBe(0);
    s.remove('b');
    s.remove('missing');
    expect(selectTransferIds(transferStore.getState())).toEqual(['c', 'a']);
  });

  it('is cleared with the other room-scoped stores and on room.exit, so nothing survives into the next room', () => {
    transferStore.getState().upsert(info('a'));
    resetRoomScopedStores();
    expect(transferStore.getState().transfers.size).toBe(0);

    const bus = new EventBus();
    const unbind = bindStores(bus);
    transferStore.getState().upsert(info('b'));
    bus.emit('room.exit', { reason: 'user' });
    expect(transferStore.getState().transfers.size).toBe(0);
    unbind();
  });

  it('keeps the same state object when reset is a no-op (no useless re-render)', () => {
    const before = transferStore.getState().transfers;
    transferStore.getState().reset();
    expect(transferStore.getState().transfers).toBe(before);
  });
});
