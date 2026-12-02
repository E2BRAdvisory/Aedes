import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { getChat, subscribeChatEngine } from '../../../app/services';
import { useI18n } from '../../../i18n/react';
import { CONVERSATION_AI, chatStore, useChatStore } from '../../../store/chatStore';
import { ChatTools } from './ChatTools';
import { ConversationList } from './ConversationList';
import { Pinned } from './Pinned';
import { stopSpeaking } from './tts';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { usePeerName, usePeerPresent } from './names';
import './chat.css';

/**
 * The Chat tab of the Tabularium (P5-T01): conversations, messages and the message box. It reads `chatStore` and calls the chat
 * engine of `app/services`; it never touches a DataChannel or the signaling client. While it is mounted the active conversation
 * counts as read (`chatStore.viewing`); when the drawer closes or another tab opens, new messages count as unread again.
 */
export function ChatTab() {
  const { t } = useI18n();
  const active = useChatStore((s) => s.activeConversation);
  const engine = useSyncExternalStore(subscribeChatEngine, getChat);
  const isAi = active === CONVERSATION_AI;
  const isPrivate = active !== 'all' && !isAi;
  const present = usePeerPresent(active);
  const name = usePeerName(active);

  useEffect(() => {
    chatStore.getState().setViewing(true);
    return () => {
      chatStore.getState().setViewing(false);
      stopSpeaking(); // a message being read aloud stops with the panel (drawer closed, another tab, unmount)
    };
  }, []);

  const select = useCallback((conversation: string) => {
    chatStore.getState().setActiveConversation(conversation);
  }, []);

  // a conversation with someone who left stays readable but cannot take messages; so does the assistant's (it answers in its own tab)
  let disabledText: string | undefined;
  if (isAi) disabledText = t('The assistant answers in its own tab', { ns: 'labels' });
  else if (isPrivate && !present) disabledText = t('{{name}} left the room', { ns: 'labels', vars: { name: name ?? t('This participant', { ns: 'labels' }) } });
  else if (!engine.active) disabledText = t('You are not connected to the room', { ns: 'labels' });

  return (
    <section className="ae-chat" aria-label={t('Chat', { ns: 'labels' })}>
      <ChatTools />
      <ConversationList active={active} onSelect={select} />
      <Pinned conversation={active} />
      <MessageList conversation={active} />
      <Composer key={active} conversation={active} disabledText={disabledText} />
    </section>
  );
}
