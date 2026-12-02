import { createStore, useStore } from 'zustand';

import {
  type ChatKind,
  ChatEmojiMaxLen,
  ChatRecipientsMax,
  ChatTextMaxLen,
  EmojiPresentationSelector,
  EmojiRanges,
} from '../core/signaling/protocol.gen';

/** Conversation ids: 'all' (room), 'ai', or the peerId of a private conversation. */
export type ConversationId = string;
export const CONVERSATION_ALL = 'all';
export const CONVERSATION_AI = 'ai';
/** Oldest messages are dropped beyond this count (memory bound for very long calls). */
export const CHAT_MAX_MESSAGES = 2000;
/** The protocol bounds neither distinct reactions per message nor reactors; these local caps keep each update O(1). */
export const CHAT_REACTIONS_MAX_PER_MESSAGE = 32;
export const CHAT_REACTORS_MAX_PER_EMOJI = ChatRecipientsMax;

const codePoints = (s: string): number => Array.from(s).length;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const COMBINING_RUN = /\p{M}{31,}/u;
const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

/** Mirror of Go `stripped(r, multiline=false)` (backend/internal/protocol/validate.go). */
function isStripped(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff
  );
}

/**
 * Same pipeline as Go `NormalizeText` with `Min:1, Max:ChatEmojiMaxLen`, single line (NFC, strip controls/bidi/ZWJ,
 * NFC again, combining-run bound, trim, length in code points). Returns the normalised text or `null` when Go would reject.
 */
function normalizeSingleLine(s: string, max: number): string | null {
  if (utf8Length(s) > max * 16 + 256 || LONE_SURROGATE.test(s)) return null;
  let t = s.normalize('NFC');
  const kept = Array.from(t).filter((c) => !isStripped(c.codePointAt(0) ?? 0));
  if (kept.length !== Array.from(t).length) t = kept.join('').normalize('NFC');
  if (COMBINING_RUN.test(t.normalize('NFD'))) return null;
  t = t.trim();
  const n = Array.from(t).length;
  return n < 1 || n > max ? null : t;
}

/** Go `containsEmoji`: a code point in EmojiRanges, or U+FE0F preceded by another code point. */
function containsEmoji(s: string): boolean {
  let prev = -1;
  for (const c of s) {
    const cp = c.codePointAt(0) ?? 0;
    if (cp === EmojiPresentationSelector && prev >= 0) return true;
    prev = cp;
    if (EmojiRanges.some(([lo, hi]) => cp >= lo && cp <= hi)) return true;
  }
  return false;
}

/**
 * The server's emoji rule (02 section 5.8/7.2.1): the NORMALISED text, 1..16 code points, holding an emoji. The returned
 * string is the canonical form: use it as the reaction key so keys match what the server relays. `null` = invalid.
 */
export function normalizeChatEmoji(emoji: string): string | null {
  const n = normalizeSingleLine(emoji, ChatEmojiMaxLen);
  return n !== null && containsEmoji(n) ? n : null;
}

export const isValidEmoji = (emoji: string): boolean => normalizeChatEmoji(emoji) !== null;

export const isValidChatText = (text: string): boolean => text.length <= ChatTextMaxLen * 2 && codePoints(text) <= ChatTextMaxLen;

function isHttpsUrl(u: string): boolean {
  try {
    return new URL(u).protocol === 'https:';
  } catch {
    return false;
  }
}

export interface ChatMessage {
  id: string;
  conversation: ConversationId;
  /** peerId of the author; derived from the channel/envelope, never from the message body. */
  from: string;
  to?: string;
  kind: ChatKind;
  /** Markdown source: it is rendered by react-markdown + rehype-sanitize, never as HTML. */
  text: string;
  gifUrl?: string;
  replyTo?: string;
  ts: number;
  editedTs: number | null;
  deleted: boolean;
  /** emoji -> peerIds (a Set per emoji keeps add/remove idempotent per owner). */
  reactions: Record<string, string[]>;
  translated?: string;
  enc?: boolean;
  /** Name of the author as the peers list had it when the message arrived (peers who left keep a name); the live name wins while the peer is in the room. */
  fromName?: string;
  /** Own message that no path accepted (P5-T01): shown as not delivered. */
  failed?: boolean;
}

/** A floating room reaction (`chat.room_emoji`), until the animation drops it. */
export interface EmojiBurst {
  id: number;
  emoji: string;
  /** peerId of the sender (set by the server). */
  from: string;
  ts: number;
}
/** Bursts kept at once: a flood of reactions never grows the list. */
export const EMOJI_BURSTS_MAX = 24;

export interface ChatState {
  messages: ChatMessage[];
  bursts: EmojiBurst[];
  /** Adds a floating reaction; a text that is not an emoji (by the server's rule) is ignored. */
  addBurst(emoji: string, from: string, ts: number): boolean;
  dropBurst(id: number): void;
  unread: Record<ConversationId, number>;
  activeConversation: ConversationId;
  /** True while the chat panel is on screen: a message of the active conversation counts as read only then. */
  viewing: boolean;
  pinned: string | null;

  /** Idempotent by `id` (the same message arriving over the DataChannel and the relay is stored once). */
  addMessage(message: ChatMessage, opts?: { own?: boolean }): boolean;
  /** Only the author may edit/delete: `by` must equal the stored `from`. */
  editMessage(id: string, by: string, text: string, ts: number): boolean;
  deleteMessage(id: string, by: string): boolean;
  react(id: string, by: string, emoji: string, on: boolean): void;
  setTranslation(id: string, translated: string): void;
  markRead(conversation: ConversationId): void;
  setActiveConversation(conversation: ConversationId): void;
  /** The chat panel mounts (true: the active conversation is read at once) or goes away (false: new messages count as unread). */
  setViewing(viewing: boolean): void;
  /** An own message that could not be delivered by any path. */
  markFailed(id: string): void;
  setPinned(id: string | null): void;
  clear(): void;
  exportJson(): string;
  reset(): void;
}

function withoutKey<V>(rec: Record<string, V>, key: string): Record<string, V> {
  return Object.fromEntries(Object.entries(rec).filter(([k]) => k !== key));
}

const initial = () => ({
  messages: [] as ChatMessage[],
  bursts: [] as EmojiBurst[],
  unread: {} as Record<ConversationId, number>,
  activeConversation: CONVERSATION_ALL,
  viewing: false,
  pinned: null as string | null,
});

export const chatStore = createStore<ChatState>()((set, get) => {
  const patchMessage = (id: string, fn: (m: ChatMessage) => ChatMessage | null): boolean => {
    const idx = get().messages.findIndex((m) => m.id === id);
    const cur = get().messages[idx];
    if (!cur) return false;
    const next = fn(cur);
    if (!next) return false;
    set((s) => ({ messages: s.messages.map((m, i) => (i === idx ? next : m)) }));
    return true;
  };

  let burstSeq = 0;
  return {
    ...initial(),
    addBurst: (rawEmoji, from, ts) => {
      const emoji = normalizeChatEmoji(rawEmoji);
      if (emoji === null) return false;
      set((s) => ({ bursts: [...s.bursts, { id: ++burstSeq, emoji, from, ts }].slice(-EMOJI_BURSTS_MAX) }));
      return true;
    },
    dropBurst: (id) => {
      set((s) => (s.bursts.some((b) => b.id === id) ? { bursts: s.bursts.filter((b) => b.id !== id) } : s));
    },
    addMessage: (message, opts) => {
      if (!isValidChatText(message.text)) return false;
      if (message.gifUrl !== undefined && !isHttpsUrl(message.gifUrl)) return false;
      if (get().messages.some((m) => m.id === message.id)) return false;
      set((s) => {
        const messages = [...s.messages, message].slice(-CHAT_MAX_MESSAGES);
        const mine = s.viewing && message.conversation === s.activeConversation;
        const unread = mine || opts?.own ? s.unread : { ...s.unread, [message.conversation]: (s.unread[message.conversation] ?? 0) + 1 };
        return { messages, unread };
      });
      return true;
    },
    editMessage: (id, by, text, ts) =>
      isValidChatText(text) &&
      patchMessage(id, (m) => (m.from !== by || m.deleted ? null : { ...m, text, editedTs: ts })),
    deleteMessage: (id, by) =>
      patchMessage(id, (m) => {
        if (m.from !== by || m.deleted) return null;
        const next: ChatMessage = { ...m, text: '', deleted: true, reactions: {} };
        delete next.translated;
        return next;
      }),
    react: (id, by, rawEmoji, on) => {
      const emoji = normalizeChatEmoji(rawEmoji);
      if (emoji === null) return;
      patchMessage(id, (m) => {
        if (m.deleted) return null;
        const current = m.reactions[emoji];
        if (!on && !current) return null;
        if (on && !current && Object.keys(m.reactions).length >= CHAT_REACTIONS_MAX_PER_MESSAGE) return null;
        const owners = new Set(current ?? []);
        if (on) {
          if (!owners.has(by) && owners.size >= CHAT_REACTORS_MAX_PER_EMOJI) return null;
          owners.add(by);
        } else owners.delete(by);
        const reactions = Object.fromEntries(Object.entries(m.reactions).filter(([k]) => k !== emoji));
        if (owners.size > 0) reactions[emoji] = [...owners];
        return { ...m, reactions };
      });
    },
    setTranslation: (id, translated) => {
      patchMessage(id, (m) => (m.deleted ? null : { ...m, translated }));
    },
    markRead: (conversation) => {
      set((s) => {
        if (!s.unread[conversation]) return s;
        return { unread: withoutKey(s.unread, conversation) };
      });
    },
    setActiveConversation: (conversation) => {
      set((s) => {
        return { activeConversation: conversation, unread: withoutKey(s.unread, conversation) };
      });
    },
    setViewing: (viewing) => {
      set((s) => {
        if (s.viewing === viewing) return s;
        return viewing ? { viewing, unread: withoutKey(s.unread, s.activeConversation) } : { viewing };
      });
    },
    markFailed: (id) => {
      patchMessage(id, (m) => (m.failed === true || m.deleted ? null : { ...m, failed: true }));
    },
    setPinned: (pinned) => {
      set({ pinned });
    },
    clear: () => {
      set({ messages: [], unread: {}, pinned: null });
    },
    exportJson: () => JSON.stringify(get().messages.filter((m) => !m.deleted), null, 2),
    reset: () => {
      set(initial());
    },
  };
});

export function useChatStore<T>(selector: (s: ChatState) => T): T {
  return useStore(chatStore, selector);
}

/** Conversation ids with at least one message, 'all' first. Returns a new array: use with `useShallow`. */
export const selectConversationIds = (s: ChatState): ConversationId[] => {
  const ids = new Set<string>([CONVERSATION_ALL]);
  for (const m of s.messages) ids.add(m.conversation);
  return [...ids];
};
