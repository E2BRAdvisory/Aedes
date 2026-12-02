import { useState } from 'react';

import { getChat } from '../../../app/services';
import { useButtonFlag } from '../../../app/features';
import { useI18n, type UseI18n } from '../../../i18n/react';
import { notifyMissed } from './notifyMissed';
import type { ChatMessage } from '../../../store/chatStore';
import { IconButton } from '../../../ui/IconButton';
import { SmileIcon } from '../../../ui/icons';
import { toastQueue } from '../../../ui/toastQueue';
import { QUICK_REACTIONS } from './emoji';
import { EmojiPicker } from './EmojiPicker';
import { peerNameNow } from './names';
import { useSelfId } from './names';

/** Reacts or takes the reaction back, and says so when the engine refuses. */
export async function toggleReaction(msgId: string, emoji: string, mine: boolean, refused: string, t?: UseI18n['t']): Promise<void> {
  const result = await getChat().react(msgId, emoji, mine ? 'remove' : 'add');
  if (!result.ok) toastQueue.push({ id: 'chat:reaction', kind: 'error', message: refused });
  else if (t !== undefined) notifyMissed(t, result.missed);
}

/**
 * The reactions of one message: a chip per emoji with its count (pressed when the local user used it) and a button that opens the
 * quick reactions and the full picker. Hidden when the operator switched `chat.reactions` off. A deleted message has none.
 */
export function Reactions({ message }: { message: ChatMessage }) {
  const { t } = useI18n();
  const allowed = useButtonFlag('chat', 'reactions');
  const self = useSelfId();
  const [picking, setPicking] = useState(false);
  const [full, setFull] = useState(false);
  if (!allowed || message.deleted) return null;
  const refused = t('The reaction could not be sent', { ns: 'toasts' });
  const entries = Object.entries(message.reactions);
  const react = (emoji: string) => {
    const mine = self !== null && (message.reactions[emoji] ?? []).includes(self);
    void toggleReaction(message.id, emoji, mine, refused, t);
  };

  return (
    <div className="ae-chat__reactions">
      {entries.length > 0 && (
        <ul className="ae-chat__reaction-list">
          {entries.map(([emoji, owners]) => {
            const mine = self !== null && owners.includes(self);
            const names = owners.map((id) => (id === self ? t('You', { ns: 'labels' }) : (peerNameNow(id) ?? t('A participant', { ns: 'labels' })))).join(', ');
            return (
              <li key={emoji}>
                <button
                  type="button"
                  className="ae-chat__reaction"
                  aria-pressed={mine}
                  title={names}
                  aria-label={t('{{emoji}} {{count}}: {{names}}', { ns: 'labels', vars: { emoji, count: owners.length, names } })}
                  onClick={() => {
                    react(emoji);
                  }}
                >
                  <span aria-hidden="true">{emoji}</span>
                  <span className="ae-chat__reaction-count" aria-hidden="true">
                    {owners.length}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <IconButton
        size="sm"
        label={t('Add a reaction', { ns: 'tooltips' })}
        icon={<SmileIcon size={14} />}
        pressed={picking}
        onClick={() => {
          setPicking((v) => !v);
          setFull(false);
        }}
      />
      {picking && (
        <div className="ae-chat__react-panel">
          <ul className="ae-chat__reaction-list" aria-label={t('Quick reactions', { ns: 'labels' })}>
            {QUICK_REACTIONS.map((emoji) => (
              <li key={emoji}>
                <button
                  type="button"
                  className="ae-chat__reaction"
                  onClick={() => {
                    react(emoji);
                    setPicking(false);
                  }}
                >
                  {emoji}
                </button>
              </li>
            ))}
            <li>
              <button
                type="button"
                className="ae-chat__reaction"
                aria-expanded={full}
                onClick={() => {
                  setFull((v) => !v);
                }}
              >
                {t('More', { ns: 'buttons' })}
              </button>
            </li>
          </ul>
          {full && (
            <EmojiPicker
              label={t('Emoji', { ns: 'labels' })}
              onPick={(emoji) => {
                react(emoji);
                setPicking(false);
                setFull(false);
              }}
              onClose={() => {
                setFull(false);
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
