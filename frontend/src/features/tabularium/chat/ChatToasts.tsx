import { useEffect } from 'react';

import { useI18n } from '../../../i18n/react';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { uiStore } from '../../../store/uiStore';
import { toastQueue } from '../../../ui/toastQueue';
import { peerNameNow, selfIdNow } from './names';

/** Characters of a message shown in its toast. */
export const TOAST_TEXT_MAX = 90;

/** One line of plain text: whitespace collapsed, cut at `max` code points with an ellipsis. Markdown is not interpreted (a toast is text). */
export function toastSnippet(text: string, max = TOAST_TEXT_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const cps = Array.from(flat);
  return cps.length <= max ? flat : `${cps.slice(0, max - 1).join('')}…`;
}

/** The incoming messages added to `next` after the one with id `lastSeen` (all of them when it is gone). Pure; used by the tests. */
export function messagesAfter(next: readonly ChatMessage[], lastSeen: string | null): ChatMessage[] {
  if (lastSeen === null) return [...next];
  const at = next.findLastIndex((m) => m.id === lastSeen);
  return at < 0 ? [...next] : next.slice(at + 1);
}

/**
 * Toasts for the messages that arrive while the chat panel is not on screen (drawer closed or another tab open), with a button that
 * opens the conversation. One toast per conversation, updated in place, so a burst never piles up. History present at mount is
 * not announced. Their polite region is also what the screen reader hears: `store/liveAnnouncements` stays silent for chat messages
 * while the panel is not on screen, so a message is never read twice. Renders nothing; mount once in the room.
 */
export function ChatToasts() {
  const { t } = useI18n();
  useEffect(() => {
    let lastSeen: string | null = chatStore.getState().messages.at(-1)?.id ?? null;
    return chatStore.subscribe((state) => {
      const tail = state.messages.at(-1)?.id ?? null;
      if (tail === lastSeen) return;
      const fresh = messagesAfter(state.messages, lastSeen);
      lastSeen = tail;
      if (state.viewing) return;
      const self = selfIdNow();
      const latest = new Map<string, ChatMessage>();
      for (const m of fresh) if (m.from !== self && !m.deleted) latest.set(m.conversation, m);
      for (const [conversation, m] of latest) {
        const name = peerNameNow(m.from) ?? t('A participant', { ns: 'labels' });
        const text = toastSnippet(m.text);
        const isPrivate = conversation !== 'all' && conversation !== 'ai';
        toastQueue.push({
          id: `chat:${conversation}`,
          kind: 'info',
          message: isPrivate ? t('{{name}} (private): {{text}}', { ns: 'toasts', vars: { name, text } }) : t('{{name}}: {{text}}', { ns: 'toasts', vars: { name, text } }),
          actionLabel: t('Open chat', { ns: 'toasts' }),
          onAction: () => {
            chatStore.getState().setActiveConversation(conversation);
            uiStore.getState().openTabularium('chat');
          },
        });
      }
    });
  }, [t]);
  return null;
}
