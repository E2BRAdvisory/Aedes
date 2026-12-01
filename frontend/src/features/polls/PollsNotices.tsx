import { useEffect, useRef } from 'react';

import { useI18n } from '../../i18n/react';
import type { PollView } from '../../core/signaling/protocol.gen';
import { useCollabStore } from '../../store/collabStore';
import { roomStore, useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { PANEL_POLLS } from './panel';

/**
 * A poll counts as news only if it was created this recently by the server clock. A late joiner whose room holds exactly one poll sees the
 * list go from none to one, which looks like a creation: the age of the poll tells them apart.
 */
export const NEWS_WINDOW_MS = 30_000;

/** Longest question quoted in a toast (code points); the panel shows it whole. */
const QUOTE_MAX = 100;

const quote = (text: string): string => {
  const points = Array.from(text);
  return points.length <= QUOTE_MAX ? text : `${points.slice(0, QUOTE_MAX - 1).join('')}…`;
};

/** A live creation: the room view is the previous one plus ONE poll at the end (`poll.update` of a new id), nothing else changed. */
export function newPollOf(before: readonly PollView[], after: readonly PollView[]): PollView | null {
  const added = after.at(-1);
  if (added === undefined || after.length !== before.length + 1) return null;
  return before.every((p, i) => after[i]?.id === p.id) ? added : null;
}

/**
 * Tells the user about a poll somebody else just started: a toast with a "View polls"
 * action (the toast is a live region and is read out by itself; only an announcement when the polls panel is already open: the card is right there). Snapshots (join, resume, a breakout move)
 * replace the list and are NOT news; neither is a poll older than `NEWS_WINDOW_MS` (a late joiner's one existing poll). Renders nothing; mounted once in the room page.
 */
export function PollsNotices() {
  const { t } = useI18n();
  const enabled = useRoomStore((s) => s.serverInfo?.features.polls === true);
  const polls = useCollabStore((s) => s.polls);
  const before = useRef<readonly PollView[] | null>(null);
  useEffect(() => {
    const previous = before.current;
    before.current = polls;
    if (previous === null || !enabled) return;
    const added = newPollOf(previous, polls);
    if (added === null || added.isMine) return;
    const serverNow = Date.now() + roomStore.getState().clockOffsetMs;
    if (serverNow - added.createdAt > NEWS_WINDOW_MS) return;
    const title = t('{{name}} started a poll', { ns: 'toasts', vars: { name: added.creatorName } });
    if (uiStore.getState().panels.includes(PANEL_POLLS)) {
      // the card is right there: a polite announcement is enough (a toast is a live region itself, so it is not announced twice)
      announce(`${title}: ${added.question}`);
      return;
    }
    toastQueue.push({
      id: 'polls-new',
      kind: 'info',
      title,
      message: quote(added.question),
      actionLabel: t('View polls', { ns: 'buttons' }),
      onAction: () => {
        uiStore.getState().open(PANEL_POLLS);
      },
    });
  }, [polls, enabled, t]);
  // leaving the room: the toast would offer a panel of a room that is gone
  useEffect(
    () => () => {
      toastQueue.dismiss('polls-new');
    },
    [],
  );
  return null;
}
