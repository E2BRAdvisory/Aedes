import { clavisService } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Dialog } from '../../ui/Dialog';
import { buildInviteLink } from './inviteLink';
import { RoomQr } from './RoomQr';

export interface RoomQrDialogProps {
  open: boolean;
  onClose: () => void;
  /** Room the invite points at (the main room: the room key is bound to it). */
  inviteSlug: string;
  /** Put the room key in the code. Only ever true after an explicit choice ("Show QR code with the room key"). */
  withKey: boolean;
}

/**
 * Limen: a dialog with the QR code of the invite link, so somebody next to you can scan it. The link is built when the code is drawn; with
 * `withKey` it carries `#clavis`, which therefore exists only in this canvas (and in the memory of the key service): not in the DOM, not in a
 * request, not in a log. The dialog says so when the key is inside.
 */
export function RoomQrDialog({ open, onClose, inviteSlug, withKey }: RoomQrDialogProps) {
  const { t } = useI18n();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      title={t('Room QR code', { ns: 'dialogs' })}
      description={withKey ? t('This code includes the room key. Show it only to people you want in the room.', { ns: 'dialogs' }) : t('Scan it with a phone camera to open the room.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
    >
      <RoomQr getText={() => buildInviteLink(window.location.origin, inviteSlug, withKey ? clavisService.shareFragment() : '')} revision={withKey ? 'key' : 'plain'} />
    </Dialog>
  );
}
