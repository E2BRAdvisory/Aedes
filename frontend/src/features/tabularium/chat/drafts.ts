/**
 * Unsent text per conversation. The chat panel unmounts when the drawer closes or another tab opens, and a half-written message
 * must survive that. Keys carry the local peer id (new at every join), so a draft never leaks into another session; the map is
 * bounded and only ever holds text the user typed.
 */
const DRAFTS_MAX = 64;
const drafts = new Map<string, string>();

const keyOf = (self: string | null, conversation: string): string => `${self ?? ''}|${conversation}`;

export function readDraft(self: string | null, conversation: string): string {
  return drafts.get(keyOf(self, conversation)) ?? '';
}

export function writeDraft(self: string | null, conversation: string, text: string): void {
  const key = keyOf(self, conversation);
  drafts.delete(key);
  if (text === '') return;
  drafts.set(key, text);
  if (drafts.size > DRAFTS_MAX) {
    const oldest = drafts.keys().next();
    if (oldest.done !== true) drafts.delete(oldest.value);
  }
}

export function clearDrafts(): void {
  drafts.clear();
}
