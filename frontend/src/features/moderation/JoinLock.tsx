import { useState } from 'react';

import { moderation } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { MenuCheckboxItem } from '../../ui';
import { toastQueue } from '../../ui/toastQueue';

/**
 * Join lock switch (a checkbox item of the moderation menu): while on, nobody new can join. Its state is the server's
 * (`roomStore.joinLocked`, from `room.updated`): a click only sends the request; a refusal leaves the state as it was
 * and says why.
 */
export function JoinLock() {
  const { t, translateError } = useI18n();
  const joinLocked = useRoomStore((s) => s.joinLocked);
  const [busy, setBusy] = useState(false);
  const toggle = (next: boolean) => {
    if (busy) return;
    setBusy(true);
    void moderation
      .setJoinLock(next)
      .then(
        (outcome) => {
          if (outcome.ok) toastQueue.push({ kind: 'success', message: next ? t('Joining is locked', { ns: 'toasts' }) : t('Joining is open again', { ns: 'toasts' }) });
          else toastQueue.push({ kind: 'error', message: translateError(outcome.code) });
        },
        () => {
          toastQueue.push({ kind: 'error', message: translateError('client.disconnected') });
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <MenuCheckboxItem checked={joinLocked} onCheckedChange={toggle} disabled={busy}>
      {t('Lock joining', { ns: 'buttons' })}
    </MenuCheckboxItem>
  );
}
