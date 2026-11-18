import { useEffect } from 'react';

import { useI18n } from '../../i18n/react';
import { moderationStore, useModerationStore, type ModerationNotice } from '../../store/moderationStore';
import { toastQueue } from '../../ui/toastQueue';

/**
 * Shows what a moderator did to the local user ("X muted you"). The receipts come from `moderationStore`, written by the
 * store bindings only for a `moderation.*` delivered by the server from a host or presenter, so a notice always names a
 * real moderator. The name is rendered as text. Notices are `info` toasts, announced politely by the toast viewport (`role="status"`): this component adds no second live region, to avoid announcing twice.
 */
export function Notices() {
  const { t } = useI18n();
  const notices = useModerationStore((s) => s.notices);
  useEffect(() => {
    for (const n of notices) {
      toastQueue.push({ id: `moderation-${n.id}`, kind: 'info', message: messageOf(n, t) });
      moderationStore.getState().consume(n.id);
    }
  }, [notices, t]);
  return null;
}

function messageOf(n: ModerationNotice, t: ReturnType<typeof useI18n>['t']): string {
  const vars = { name: n.byName };
  switch (n.action) {
    case 'mute':
      return t('{{name}} muted you', { ns: 'toasts', vars });
    case 'hide':
      return t('{{name}} turned off your camera', { ns: 'toasts', vars });
    case 'stop_screen':
      return t('{{name}} stopped your screen share', { ns: 'toasts', vars });
    case 'noise_suppression':
      return n.enabled === true ? t('{{name}} turned on noise suppression for you', { ns: 'toasts', vars }) : t('{{name}} turned off noise suppression for you', { ns: 'toasts', vars });
  }
}
