import type { UseI18n } from '../../../i18n/react';
import { toastQueue } from '../../../ui/toastQueue';

/**
 * Edit, delete and reaction travel on the collab DataChannel only (02 7.2.1 has no relay for them): a participant whose channel was not
 * open misses the change. Say so, once (the toast is updated in place). No retry: the missed peers keep the old text / message until the
 * author acts again.
 */
export function notifyMissed(t: UseI18n['t'], missed: readonly string[]): void {
  if (missed.length === 0) return;
  toastQueue.push({ id: 'chat:missed', kind: 'warning', message: t('Not delivered to {{count}} participants', { ns: 'toasts', count: missed.length }) });
}
