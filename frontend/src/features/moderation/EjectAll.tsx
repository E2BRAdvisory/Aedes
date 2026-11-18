import { getRoomSession, moderation } from '../../app/services';
import { navigate } from '../../app/navigation';
import { useI18n } from '../../i18n/react';
import { toastQueue } from '../../ui/toastQueue';
import { ConfirmDialog } from './ConfirmDialog';
import { ejectAll } from './actions';

export interface EjectAllProps {
  /** `eject`: remove everyone else. `leaveForAll`: remove everyone else, then leave the room. */
  mode: 'eject' | 'leaveForAll';
  onClose: () => void;
}

/**
 * Confirmation of "remove everyone" and of "leave for all" (`moderation.eject_all` followed by leaving). The local user
 * leaves only after the server confirmed the ejection: on a refusal the room stays as it is and the error is shown.
 */
export function EjectAll({ mode, onClose }: EjectAllProps) {
  const tools = useI18n();
  const { t, translateError } = tools;
  const leave = mode === 'leaveForAll';

  const confirm = async (reason: string | undefined) => {
    if (!leave) {
      await ejectAll(reason, tools);
      return;
    }
    let outcome;
    try {
      outcome = await moderation.ejectAll(reason);
    } catch {
      outcome = { ok: false as const, code: 'client.disconnected' };
    }
    if (!outcome.ok) {
      toastQueue.push({ kind: 'error', message: translateError(outcome.code) });
      return;
    }
    getRoomSession()?.leave();
    navigate('/');
  };

  return (
    <ConfirmDialog
      title={leave ? t('Leave for everyone?', { ns: 'dialogs' }) : t('Remove everyone?', { ns: 'dialogs' })}
      description={
        leave
          ? t('Everyone else is removed from the room and you leave.', { ns: 'dialogs' })
          : t('Everyone else is removed from the room. You stay.', { ns: 'dialogs' })
      }
      confirmLabel={leave ? t('Leave for everyone', { ns: 'buttons' }) : t('Remove everyone', { ns: 'buttons' })}
      withReason
      onConfirm={confirm}
      onClose={onClose}
    />
  );
}
