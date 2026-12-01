import { beforeEach, describe, expect, it } from 'vitest';

import { BREAKOUT_HELP_MAX, BREAKOUT_MESSAGES_MAX, breakoutStore } from './breakoutStore';

beforeEach(() => {
  breakoutStore.getState().reset();
});

describe('breakoutStore', () => {
  it('starts idle and empty', () => {
    expect(breakoutStore.getState()).toMatchObject({ migration: { status: 'idle', roomName: null }, warning: null, messages: [], help: [] });
  });

  it('keeps the latest messages only, each with its own id; dismiss removes one', () => {
    const s = breakoutStore.getState();
    for (let i = 0; i < BREAKOUT_MESSAGES_MAX + 2; i++) s.pushMessage({ message: `m${String(i)}`, fromName: 'Ada', fromPeerId: 'p', at: i });
    const kept = breakoutStore.getState().messages;
    expect(kept.map((m) => m.message)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6']);
    expect(new Set(kept.map((m) => m.id)).size).toBe(kept.length);
    s.dismissMessage(kept[0]?.id ?? -1);
    expect(breakoutStore.getState().messages).toHaveLength(BREAKOUT_MESSAGES_MAX - 1);
    s.dismissMessage(9999); // unknown: nothing changes
    expect(breakoutStore.getState().messages).toHaveLength(BREAKOUT_MESSAGES_MAX - 1);
  });

  it('a newer help request of the same room replaces the older one; the list is bounded', () => {
    const s = breakoutStore.getState();
    s.pushHelp({ roomIndex: 1, roomName: 'Room 2', peerName: 'Bo', at: 1 });
    s.pushHelp({ roomIndex: 1, roomName: 'Room 2', peerName: 'Cy', at: 2 });
    expect(breakoutStore.getState().help).toMatchObject([{ peerName: 'Cy' }]);
    for (let i = 0; i < BREAKOUT_HELP_MAX + 5; i++) s.pushHelp({ roomIndex: i + 10, roomName: 'r', peerName: 'x', at: i });
    expect(breakoutStore.getState().help).toHaveLength(BREAKOUT_HELP_MAX);
  });

  it('the migration view starts and ends; ending an idle one changes nothing (no new object, no render)', () => {
    const s = breakoutStore.getState();
    const idle = breakoutStore.getState().migration;
    s.endMigration();
    expect(breakoutStore.getState().migration).toBe(idle);
    s.setMigration({ status: 'moving', roomName: 'Room 1', isMain: false, reason: 'host' });
    expect(breakoutStore.getState().migration.status).toBe('moving');
    s.endMigration();
    expect(breakoutStore.getState().migration).toBe(idle);
  });

  it('reset is a no-op on an empty store and clears everything otherwise', () => {
    const before = breakoutStore.getState();
    before.reset();
    expect(breakoutStore.getState().messages).toBe(before.messages);
    before.setWarning({ endsAt: 1, remainingMs: 1 });
    before.pushMessage({ message: 'x', fromName: 'a', fromPeerId: 'p', at: 1 });
    before.reset();
    expect(breakoutStore.getState()).toMatchObject({ warning: null, messages: [], help: [], migration: { status: 'idle' } });
  });
});
