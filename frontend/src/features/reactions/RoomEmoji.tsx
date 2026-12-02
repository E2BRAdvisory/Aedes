import { useEffect, useRef } from 'react';

import { getChat } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { IconButton } from '../../ui/IconButton';
import { XIcon } from '../../ui/icons';
import { toastQueue } from '../../ui/toastQueue';
import { ROOM_EMOJI } from '../tabularium/chat/emoji';

export interface RoomEmojiProps {
  open: boolean;
  onClose: () => void;
}

/**
 * The reactions bar of the room: one press sends a floating emoji to everybody (`chat.room_emoji`; the server limits it to 3 a second).
 * Opened by the More menu or the `e` shortcut; focus goes to the first emoji and comes back to where it was when the bar closes;
 * Escape closes it. Non-modal: the call goes on behind it.
 */
export function RoomEmoji({ open, onClose }: RoomEmojiProps) {
  const { t } = useI18n();
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    bar.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => {
      if (before?.isConnected === true) before.focus();
    };
  }, [open]);

  if (!open) return null;
  const send = (emoji: string) => {
    const result = getChat().roomEmoji(emoji);
    if (!result.ok) toastQueue.push({ id: 'room-emoji', kind: 'error', message: t('The reaction could not be sent', { ns: 'toasts' }) });
  };
  return (
    <div
      ref={bar}
      className="ae-room-emoji"
      role="toolbar"
      aria-label={t('Reactions', { ns: 'labels' })}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {ROOM_EMOJI.map((emoji) => (
        <button
          key={emoji}
          type="button"
          className="ae-room-emoji__item"
          onClick={() => {
            send(emoji);
          }}
        >
          {emoji}
        </button>
      ))}
      <IconButton size="sm" label={t('Close', { ns: 'buttons' })} icon={<XIcon size={14} />} onClick={onClose} />
    </div>
  );
}
