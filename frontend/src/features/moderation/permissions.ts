import type { Role } from '../../core/signaling/protocol.gen';

/**
 * Who may do what (02 section 5.6): every moderation request is presenter-level, the host counts as presenter-level.
 * A presenter cannot target the host with kick, ban or mute (`auth.forbidden`); nobody targets themselves
 * (`peer.self_target`). The server decides; this table only decides what the UI offers.
 *
 * | self role  | target     | mute / kick / ban | hide | stop screen            | room actions |
 * |------------|------------|-------------------|------|------------------------|--------------|
 * | guest      | any        | absent            | absent | absent               | absent       |
 * | presenter  | guest, presenter | enabled     | enabled | enabled if sharing  | enabled      |
 * | presenter  | host       | disabled (reason) | enabled | enabled if sharing  | enabled      |
 * | host       | any other  | enabled           | enabled | enabled if sharing  | enabled      |
 * | any        | self       | absent            | absent | absent               | -            |
 */
export type PeerAction = 'mute' | 'hide' | 'stopScreen' | 'kick' | 'ban';

export type Availability = { state: 'hidden' } | { state: 'enabled' } | { state: 'disabled'; reason: 'host_protected' };

export interface PeerActionContext {
  selfId: string | null;
  selfRole: Role | null;
  targetId: string;
  targetRole: Role;
  targetSharingScreen: boolean;
}

export const canModerate = (role: Role | null): boolean => role === 'host' || role === 'presenter';

const HIDDEN: Availability = { state: 'hidden' };
const ENABLED: Availability = { state: 'enabled' };
const HOST_PROTECTED: Availability = { state: 'disabled', reason: 'host_protected' };

export function peerActionAvailability(action: PeerAction, c: PeerActionContext): Availability {
  if (!canModerate(c.selfRole) || c.selfId === null || c.targetId === c.selfId) return HIDDEN;
  if (action === 'stopScreen' && !c.targetSharingScreen) return HIDDEN;
  const protectedAction = action === 'mute' || action === 'kick' || action === 'ban';
  if (protectedAction && c.targetRole === 'host' && c.selfRole !== 'host') return HOST_PROTECTED;
  return ENABLED;
}

export const PEER_ACTIONS: readonly PeerAction[] = ['mute', 'hide', 'stopScreen', 'kick', 'ban'];

export const isDestructive = (action: PeerAction): boolean => action === 'kick' || action === 'ban';

/** Length in Unicode code points (the protocol counts code points, not UTF-16 units). */
export const codePoints = (s: string): number => Array.from(s).length;

/** UTF-8 byte length (the room password limit is in bytes). */
export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;
