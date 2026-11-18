import { describe, expect, it } from 'vitest';

import type { Role } from '../../core/signaling/protocol.gen';
import { PEER_ACTIONS, canModerate, peerActionAvailability, type Availability, type PeerAction } from './permissions';

const ctx = (selfRole: Role | null, targetRole: Role, over: { targetId?: string; screen?: boolean } = {}) => ({
  selfId: 'me',
  selfRole,
  targetId: over.targetId ?? 'p1',
  targetRole,
  targetSharingScreen: over.screen ?? true,
});

const E: Availability = { state: 'enabled' };
const H: Availability = { state: 'hidden' };
const D: Availability = { state: 'disabled', reason: 'host_protected' };

// role x target x action, from 02 section 5.6
const matrix: Array<[Role | null, Role, Record<PeerAction, Availability>]> = [
  [null, 'guest', { mute: H, hide: H, stopScreen: H, kick: H, ban: H }],
  ['guest', 'guest', { mute: H, hide: H, stopScreen: H, kick: H, ban: H }],
  ['guest', 'host', { mute: H, hide: H, stopScreen: H, kick: H, ban: H }],
  ['presenter', 'guest', { mute: E, hide: E, stopScreen: E, kick: E, ban: E }],
  ['presenter', 'presenter', { mute: E, hide: E, stopScreen: E, kick: E, ban: E }],
  ['presenter', 'host', { mute: D, hide: E, stopScreen: E, kick: D, ban: D }],
  ['host', 'guest', { mute: E, hide: E, stopScreen: E, kick: E, ban: E }],
  ['host', 'presenter', { mute: E, hide: E, stopScreen: E, kick: E, ban: E }],
];

describe('peerActionAvailability', () => {
  it.each(matrix)('self %s, target %s', (self, target, expected) => {
    for (const action of PEER_ACTIONS) expect(peerActionAvailability(action, ctx(self, target))).toEqual(expected[action]);
  });

  it('offers nothing on oneself', () => {
    for (const action of PEER_ACTIONS) expect(peerActionAvailability(action, ctx('host', 'host', { targetId: 'me' }))).toEqual(H);
  });

  it('offers "stop screen" only to a peer that is sharing', () => {
    expect(peerActionAvailability('stopScreen', ctx('host', 'guest', { screen: false }))).toEqual(H);
  });

  it('knows who may moderate', () => {
    expect([null, 'guest', 'presenter', 'host'].map((r) => canModerate(r as Role | null))).toEqual([false, false, true, true]);
  });
});
