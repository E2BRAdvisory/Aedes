import { useI18n } from '../../../i18n/react';
import { chatStore, useChatStore } from '../../../store/chatStore';
import { IconButton } from '../../../ui/IconButton';
import { PinIcon, XIcon } from '../../../ui/icons';
import { toastSnippet } from './ChatToasts';

/** The pinned message of the conversation on screen, as one line above the log. Local to this browser: nobody else sees a pin. */
export function Pinned({ conversation }: { conversation: string }) {
  const { t } = useI18n();
  const message = useChatStore((s) => (s.pinned === null ? undefined : s.messages.find((m) => m.id === s.pinned && m.conversation === conversation)));
  if (message === undefined || message.deleted) return null;
  return (
    <div className="ae-chat__pinned" role="note" aria-label={t('Pinned message', { ns: 'labels' })}>
      <PinIcon size={14} aria-hidden="true" />
      <span className="ae-chat__pinned-text" dir="auto">
        {toastSnippet(message.text, 140)}
      </span>
      <IconButton
        size="sm"
        label={t('Unpin', { ns: 'buttons' })}
        icon={<XIcon size={14} />}
        onClick={() => {
          chatStore.getState().setPinned(null);
        }}
      />
    </div>
  );
}
