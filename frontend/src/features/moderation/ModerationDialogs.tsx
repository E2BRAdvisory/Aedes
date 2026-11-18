import { useEffect } from 'react';
import { useStore } from 'zustand';

import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';
import { ConfirmDialog } from './ConfirmDialog';
import { EjectAll } from './EjectAll';
import { RoomLock } from './RoomLock';
import { banOne, kickOne } from './actions';
import { moderationDialogStore, useModerationDialog } from './dialogState';
import { canModerate, peerActionAvailability } from './permissions';

/**
 * Host of the moderation dialogs (kick, ban, remove everyone, leave for all, room lock): mount it once in the room.
 * An open dialog closes by itself when the own role stops being host/presenter, when the target left the room, or when
 * the target became the host while the actor is only a presenter.
 */
export function ModerationDialogs() {
  const { t, translateError } = useI18n();
  const dialog = useModerationDialog();
  const selfRole = useRoomStore((s) => s.role);
  const selfId = useRoomStore((s) => s.selfPeerId);
  const targetId = dialog?.kind === 'kick' || dialog?.kind === 'ban' ? dialog.peerId : null;
  const target = useStore(peersStore, (s) => (targetId === null ? undefined : s.peers.get(targetId)));
  const close = () => {
    moderationDialogStore.getState().close();
  };

  const stillAllowed = (() => {
    if (dialog === null) return true;
    if (!canModerate(selfRole)) return false;
    if (dialog.kind === 'kick' || dialog.kind === 'ban') {
      if (target === undefined) return false;
      return peerActionAvailability(dialog.kind, { selfId, selfRole, targetId: target.peerId, targetRole: target.role, targetSharingScreen: false }).state === 'enabled';
    }
    return true;
  })();
  useEffect(() => {
    if (!stillAllowed) moderationDialogStore.getState().close();
  }, [stillAllowed]);

  if (dialog === null || !stillAllowed) return null;
  const tools = { t, translateError };
  switch (dialog.kind) {
    case 'kick':
      return (
        <ConfirmDialog
          title={t('Remove {{name}}?', { ns: 'dialogs', vars: { name: dialog.name } })}
          description={t('{{name}} is removed from the room right away. They can join again.', { ns: 'dialogs', vars: { name: dialog.name } })}
          confirmLabel={t('Remove', { ns: 'buttons' })}
          withReason
          onConfirm={(reason) => kickOne(dialog.peerId, dialog.name, reason, tools)}
          onClose={close}
        />
      );
    case 'ban':
      return (
        <ConfirmDialog
          title={t('Ban {{name}}?', { ns: 'dialogs', vars: { name: dialog.name } })}
          description={t('{{name}} is removed from the room and cannot join it again.', { ns: 'dialogs', vars: { name: dialog.name } })}
          confirmLabel={t('Ban', { ns: 'buttons' })}
          withReason
          onConfirm={(reason) => banOne(dialog.peerId, dialog.name, reason, tools)}
          onClose={close}
        />
      );
    case 'ejectAll':
      return <EjectAll mode="eject" onClose={close} />;
    case 'leaveForAll':
      return <EjectAll mode="leaveForAll" onClose={close} />;
    case 'roomLock':
      return <RoomLock onClose={close} />;
  }
}
