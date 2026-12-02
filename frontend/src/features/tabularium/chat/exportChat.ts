import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { roomStore } from '../../../store/roomStore';
import { peerNameNow } from './names';

export interface ExportedMessage {
  id: string;
  from: string;
  fromName: string | null;
  at: string;
  text: string;
  edited: boolean;
  replyTo?: string;
  reactions: Record<string, (string | null)[]>;
}
export interface ExportedConversation {
  /** `all`, `ai` or the peer id of a private conversation. */
  id: string;
  /** Name of the other participant for a private conversation. */
  with: string | null;
  messages: ExportedMessage[];
}
export interface ChatExport {
  format: 'aedes-chat';
  version: 1;
  room: string | null;
  exportedAt: string;
  conversations: ExportedConversation[];
}

/**
 * The chat as data, grouped per conversation, oldest first. Deleted messages are left out (a tombstone has no content) and a message
 * with no conversation of its own is never invented. Pure apart from the name lookup `nameOf`.
 */
export function buildChatExport(messages: readonly ChatMessage[], room: string | null, now: Date, nameOf: (peerId: string) => string | null): ChatExport {
  const groups = new Map<string, ExportedMessage[]>();
  for (const m of messages) {
    if (m.deleted) continue;
    const entry: ExportedMessage = {
      id: m.id,
      from: m.from,
      fromName: nameOf(m.from),
      at: new Date(m.ts).toISOString(),
      text: m.text,
      edited: m.editedTs !== null,
      reactions: Object.fromEntries(Object.entries(m.reactions).map(([emoji, owners]) => [emoji, owners.map((id) => nameOf(id))])),
    };
    if (m.replyTo !== undefined) entry.replyTo = m.replyTo;
    const list = groups.get(m.conversation);
    if (list === undefined) groups.set(m.conversation, [entry]);
    else list.push(entry);
  }
  const ordered = [...groups.keys()].sort((a, b) => (a === 'all' ? -1 : b === 'all' ? 1 : a.localeCompare(b)));
  return {
    format: 'aedes-chat',
    version: 1,
    room,
    exportedAt: now.toISOString(),
    conversations: ordered.map((id) => ({ id, with: id === 'all' || id === 'ai' ? null : nameOf(id), messages: groups.get(id) ?? [] })),
  };
}

/** True when there is something to export. */
export const hasExportable = (messages: readonly ChatMessage[]): boolean => messages.some((m) => !m.deleted);

export function exportFileName(room: string | null, now: Date): string {
  const slug = (room ?? 'room').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48);
  return `aedes-chat-${slug}-${now.toISOString().slice(0, 10)}.json`;
}

/** Saves the chat as a JSON file through a temporary object URL (revoked at once). Returns false when the document cannot do it. */
export function saveChatExport(now: Date = new Date()): boolean {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const room = roomStore.getState().roomId;
  const data = buildChatExport(chatStore.getState().messages, room, now, peerNameNow);
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = exportFileName(room, now);
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  }
  return true;
}
