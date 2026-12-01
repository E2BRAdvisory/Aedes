/**
 * Screen-reader announcements of room events (P5-T23): participants joining and leaving, raised hands, chat messages.
 * Plain TypeScript fed by the event bus; the text goes to the application announcer, which `<LiveAnnouncer>` renders
 * as a polite live region (no second mechanism).
 *
 * Rules: polite only; names are data, collapsed to one line and capped (the live region renders text, never HTML);
 * bursts are grouped (the first event of a kind opens a window, everything arriving in it is one sentence), so a room
 * filling up does not queue twenty announcements; the user's own events are never announced; switchable with the
 * `announcements` setting (read at event time, so the switch takes effect at once).
 */
import type { EventBus } from '../core/events/EventBus';
import { t } from '../i18n';
import { chatStore } from './chatStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { settingsStore } from './settingsStore';

export const ANNOUNCE_WINDOW_MS = 1500;
const NAME_MAX = 40;
const TEXT_MAX = 120;

export interface AnnouncementOptions {
  /** Where the sentences go: the application announcer (polite), injected by the wiring (store/ must not import ui/). Default: nowhere. */
  announce?: (message: string) => void;
  windowMs?: number;
  /** Injectable timers (tests). */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/** One line of at most `max` code points, without control or bidi-override characters. */
export function plainLine(value: string, max: number): string {
  const cleaned = Array.from(value.replace(/[\t\n\r\u2028\u2029]/g, ' '))
    .filter((c) => {
      const cp = c.codePointAt(0) ?? 0;
      return !(cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069));
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : cleaned;
}

interface ChatNote {
  name: string;
  text: string;
  priv: boolean;
}

export function bindAnnouncements(bus: EventBus, options: AnnouncementOptions = {}): () => void {
  const say = options.announce ?? ((): void => undefined);
  const windowMs = options.windowMs ?? ANNOUNCE_WINDOW_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  });

  const names = new Map<string, string>();
  const remember = (): void => {
    for (const [id, peer] of peersStore.getState().peers) names.set(id, peer.name);
  };
  remember();
  const offPeers = peersStore.subscribe(remember);

  const nameOf = (peerId: string | undefined): string => {
    const raw = peerId === undefined ? undefined : names.get(peerId);
    const line = raw === undefined ? '' : plainLine(raw, NAME_MAX);
    return line === '' ? t('A participant', { ns: 'toasts' }) : line;
  };
  const isSelf = (peerId: string | undefined): boolean => peerId !== undefined && peerId === roomStore.getState().selfPeerId;
  const on = (): boolean => settingsStore.getState().announcements;
  // P5-T01: while the chat panel is not on screen, `ChatToasts` shows (and its polite region announces) the incoming message: saying it
  // here as well would be read twice. With the panel on screen there is no toast, and the log is not a live region: this is the announcement.
  const toasted = (): boolean => !chatStore.getState().viewing;

  const joins: string[] = [];
  const leaves: string[] = [];
  const hands: string[] = [];
  const chats: ChatNote[] = [];
  const handles = new Map<unknown[], unknown>();

  const open = (bucket: unknown[], flush: () => void): void => {
    if (handles.has(bucket)) return;
    handles.set(
      bucket,
      schedule(() => {
        handles.delete(bucket);
        if (on()) flush();
        bucket.length = 0;
      }, windowMs),
    );
  };

  const flushJoins = (): void => {
    const [a, b] = joins;
    if (a === undefined) return;
    if (joins.length === 1) say(t('{{name}} joined the room', { ns: 'toasts', vars: { name: a } }));
    else if (joins.length === 2 && b !== undefined) say(t('{{first}} and {{second}} joined the room', { ns: 'toasts', vars: { first: a, second: b } }));
    else say(t('{{first}}, {{second}} and {{count}} more joined the room', { ns: 'toasts', vars: { first: a, second: b ?? '', count: joins.length - 2 } }));
  };
  const flushLeaves = (): void => {
    const [a, b] = leaves;
    if (a === undefined) return;
    if (leaves.length === 1) say(t('{{name}} left the room', { ns: 'toasts', vars: { name: a } }));
    else if (leaves.length === 2 && b !== undefined) say(t('{{first}} and {{second}} left the room', { ns: 'toasts', vars: { first: a, second: b } }));
    else say(t('{{first}}, {{second}} and {{count}} more left the room', { ns: 'toasts', vars: { first: a, second: b ?? '', count: leaves.length - 2 } }));
  };
  const flushHands = (): void => {
    const [a, b] = hands;
    if (a === undefined) return;
    if (hands.length === 1) say(t('{{name}} raised a hand', { ns: 'toasts', vars: { name: a } }));
    else if (hands.length === 2 && b !== undefined) say(t('{{first}} and {{second}} raised their hands', { ns: 'toasts', vars: { first: a, second: b } }));
    else say(t('{{count}} participants raised their hands', { ns: 'toasts', vars: { count: hands.length } }));
  };
  const flushChats = (): void => {
    const last = chats[chats.length - 1];
    if (last === undefined) return;
    if (chats.length > 1) say(t('{{count}} new chat messages', { ns: 'toasts', vars: { count: chats.length } }));
    else if (last.priv) say(t('New private message from {{name}}: {{text}}', { ns: 'toasts', vars: { name: last.name, text: last.text } }));
    else say(t('New message from {{name}}: {{text}}', { ns: 'toasts', vars: { name: last.name, text: last.text } }));
  };

  const note = (bucket: unknown[], flush: () => void): void => {
    open(bucket, flush);
  };

  const offs: Array<() => void> = [offPeers];
  offs.push(
    bus.on('room.peer.joined', ({ payload: p }) => {
      names.set(p.peer.peerId, p.peer.displayName);
      if (!on() || isSelf(p.peer.peerId)) return;
      joins.push(nameOf(p.peer.peerId));
      note(joins, flushJoins);
    }),
    bus.on('room.peer.left', ({ payload: p }) => {
      if (on() && !isSelf(p.peerId)) {
        leaves.push(nameOf(p.peerId));
        note(leaves, flushLeaves);
      }
      names.delete(p.peerId);
    }),
    bus.on('room.peer.updated', ({ payload: p }) => {
      if (p.changes.displayName !== undefined) names.set(p.peerId, p.changes.displayName);
      if (p.changes.media?.hand !== true || !on() || isSelf(p.peerId)) return;
      hands.push(nameOf(p.peerId));
      note(hands, flushHands);
    }),
    bus.on('dc.chat.msg', (p) => {
      if (!on() || isSelf(p.peerId) || toasted()) return;
      chats.push({ name: nameOf(p.peerId), text: plainLine(p.msg.text, TEXT_MAX), priv: p.msg.private });
      note(chats, flushChats);
    }),
    bus.on('chat.relay', (env) => {
      const body = env.payload.body;
      if (env.senderId === undefined || isSelf(env.senderId) || typeof (body as { text?: unknown }).text !== 'string') return; // sealed bodies are re-emitted opened as dc.chat.msg
      if (!on() || toasted()) return;
      chats.push({ name: nameOf(env.senderId), text: plainLine((body as { text: string }).text, TEXT_MAX), priv: env.targetPeerId !== undefined });
      note(chats, flushChats);
    }),
    bus.on('room.exit', () => {
      for (const handle of handles.values()) cancel(handle);
      handles.clear();
      joins.length = leaves.length = hands.length = chats.length = 0;
      names.clear();
    }),
  );

  return () => {
    for (const off of offs.splice(0)) off();
    for (const handle of handles.values()) cancel(handle);
    handles.clear();
  };
}
