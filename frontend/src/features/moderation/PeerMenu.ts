import type { Role } from '../../core/signaling/protocol.gen';
import type { TileMenuItem } from '../spatium/TileMenu';
import { hideOne, muteOne, stopScreenOne, type Tools } from './actions';
import { openModerationDialog } from './dialogState';
import { isDestructive, peerActionAvailability, type PeerAction } from './permissions';

export interface PeerTarget {
  selfId: string | null;
  selfRole: Role | null;
  peerId: string;
  name: string;
  role: Role;
  sharingScreen: boolean;
}

const ORDER: readonly PeerAction[] = ['mute', 'hide', 'stopScreen', 'kick', 'ban'];

function labelOf(action: PeerAction, t: Tools['t']): string {
  switch (action) {
    case 'mute':
      return t('Mute', { ns: 'buttons' });
    case 'hide':
      return t('Turn off camera', { ns: 'buttons' });
    case 'stopScreen':
      return t('Stop screen share', { ns: 'buttons' });
    case 'kick':
      return t('Remove from room…', { ns: 'buttons' });
    case 'ban':
      return t('Ban from room…', { ns: 'buttons' });
  }
}

/**
 * The moderation entries for one participant, in menu order. Hidden actions are absent; a presenter facing the host
 * gets the protected ones disabled with the reason in the label. `scope` limits a screen tile to its own action.
 */
export function peerMenuItems(target: PeerTarget, tools: Tools, scope: 'peer' | 'screen' = 'peer'): TileMenuItem[] {
  const { t } = tools;
  const items: TileMenuItem[] = [];
  for (const action of ORDER) {
    if (scope === 'screen' && action !== 'stopScreen') continue;
    const a = peerActionAvailability(action, {
      selfId: target.selfId,
      selfRole: target.selfRole,
      targetId: target.peerId,
      targetRole: target.role,
      targetSharingScreen: target.sharingScreen,
    });
    if (a.state === 'hidden') continue;
    const base = labelOf(action, t);
    const item: TileMenuItem = {
      id: `moderation.${action}`,
      label: a.state === 'disabled' ? t('{{action}} (the host cannot be targeted by a presenter)', { ns: 'labels', vars: { action: base } }) : base,
      disabled: a.state === 'disabled',
      onSelect: () => {
        const { peerId, name } = target;
        switch (action) {
          case 'mute':
            void muteOne(peerId, name, tools);
            return;
          case 'hide':
            void hideOne(peerId, name, tools);
            return;
          case 'stopScreen':
            void stopScreenOne(peerId, name, tools);
            return;
          case 'kick':
          case 'ban':
            openModerationDialog({ kind: action, peerId, name });
            return;
        }
      },
    };
    if (isDestructive(action)) {
      item.tone = 'danger';
      if (action === 'kick') item.separatorBefore = true;
    }
    items.push(item);
  }
  return items;
}
