import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useButtonFlag } from '../../../app/features';
import { useI18n } from '../../../i18n/react';
import { CONVERSATION_AI, CONVERSATION_ALL, selectConversationIds, useChatStore } from '../../../store/chatStore';
import { usePeersStore } from '../../../store/peersStore';
import { Select, type SelectOption } from '../../../ui/Select';
import { LockIcon } from '../../../ui/icons';
import { cx } from '../../../ui/internal/cx';
import { usePeerName, usePeerPresent } from './names';

const SEP = '\u{0}';

export interface ConversationListProps {
  active: string;
  onSelect: (conversation: string) => void;
}

/**
 * The conversations of the chat: the room (`all`), the assistant (`ai`, only once it has said something) and one private conversation
 * per participant with whom there is a message or whom the user chose. Each shows its unread count; the active one is `aria-current`.
 * A "Message privately" select starts a conversation with a participant who has none yet.
 */
export function ConversationList({ active, onSelect }: ConversationListProps) {
  const { t } = useI18n();
  const canStartPrivate = useButtonFlag('chat', 'private');
  const withMessages = useChatStore(useShallow(selectConversationIds));
  // "id NUL name" strings: compared by value, so the audio-level updates of the peers never re-render the list
  const peerKeys = usePeersStore(useShallow((s) => [...s.peers.values()].map((p) => `${p.peerId}${SEP}${p.name}`)));

  const ids = useMemo(() => {
    const list = [...withMessages];
    if (!list.includes(active)) list.push(active);
    return list;
  }, [withMessages, active]);

  const fresh: SelectOption[] = peerKeys
    .map((key) => {
      const [value = '', ...rest] = key.split(SEP);
      return { value, label: rest.join(SEP) };
    })
    .filter((o) => !ids.includes(o.value));

  return (
    <nav className="ae-chat__conversations" aria-label={t('Conversations', { ns: 'labels' })}>
      <ul className="ae-chat__conversation-list">
        {ids.map((id) => (
          <li key={id}>
            <ConversationButton id={id} active={id === active} onSelect={onSelect} />
          </li>
        ))}
      </ul>
      {canStartPrivate && fresh.length > 0 && (
        <Select
          value=""
          onValueChange={(peerId) => {
            if (peerId !== '') onSelect(peerId);
          }}
          options={fresh}
          placeholder={t('Message privately…', { ns: 'labels' })}
          label={t('Start a private conversation', { ns: 'labels' })}
          className="ae-chat__new-private"
        />
      )}
    </nav>
  );
}

function ConversationButton({ id, active, onSelect }: { id: string; active: boolean; onSelect: (id: string) => void }) {
  const { t } = useI18n();
  const unread = useChatStore((s) => s.unread[id] ?? 0);
  const isRoom = id === CONVERSATION_ALL;
  const isAi = id === CONVERSATION_AI;
  const name = usePeerName(id);
  const present = usePeerPresent(id);
  const label = isRoom ? t('Everyone', { ns: 'labels' }) : isAi ? t('Assistant', { ns: 'labels' }) : (name ?? t('Former participant', { ns: 'labels' }));
  return (
    <button
      type="button"
      className={cx('ae-chat__conversation', active && 'is-active')}
      aria-current={active ? 'true' : undefined}
      data-conversation={id}
      onClick={() => {
        onSelect(id);
      }}
    >
      {!isRoom && !isAi && <LockIcon size={12} aria-hidden="true" />}
      <span className="ae-chat__conversation-name">{label}</span>
      {!isRoom && !isAi && !present && <span className="ae-chat__conversation-left">{t('(left)', { ns: 'labels' })}</span>}
      {unread > 0 && (
        <span className="ae-chat__unread">
          <span aria-hidden="true">{unread > 99 ? '99+' : unread}</span>
          <span className="ae-visually-hidden">{t('{{count}} unread', { ns: 'labels', vars: { count: unread } })}</span>
        </span>
      )}
    </button>
  );
}
