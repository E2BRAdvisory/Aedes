import { useEffect, useRef } from 'react';

import type { LobbyEntry } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { playSound } from '../../ui/sounds';
import { toastQueue } from '../../ui/toastQueue';
import { PANEL_LOBBY } from './panel';

/** Stable id of the toast, so a burst of arrivals updates one toast instead of stacking. */
export const LOBBY_TOAST_ID = 'lobby-waiting';
const LOBBY_TOAST_MS = 10_000;

/**
 * Alerts a presenter-level user to a NEW waiter: a sound and a toast with a "Review" action (the toast is a live region, so screen
 * readers hear it). "New" means an id that was not in the previous list: the list that is already there when the component mounts
 * (a join into a busy lobby, a resume) is only counted by the badge. A peer that leaves and comes back counts again. Nothing is said
 * while `enabled` is false, but the known ids are still tracked, so a promotion to presenter alerts for who is waiting then.
 */
export function useLobbyAlerts(entries: readonly LobbyEntry[], enabled: boolean): void {
  const { t } = useI18n();
  const known = useRef<ReadonlySet<string> | null>(null);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    const previous = known.current;
    known.current = new Set(entries.map((e) => e.peerId));
    if (!enabled || previous === null) return;
    const fresh = entries.filter((e) => !previous.has(e.peerId));
    const first = fresh[0];
    if (first === undefined) return;
    void playSound('join');
    const say = tRef.current;
    toastQueue.push({
      id: LOBBY_TOAST_ID,
      kind: 'info',
      message:
        fresh.length === 1 && entries.length === 1
          ? say('{{name}} is waiting to join', { ns: 'toasts', vars: { name: first.displayName } })
          : say('{{count}} people are waiting to join', { ns: 'toasts', vars: { count: entries.length } }),
      duration: LOBBY_TOAST_MS,
      actionLabel: say('Review', { ns: 'buttons' }),
      onAction: () => {
        uiStore.getState().open(PANEL_LOBBY);
      },
    });
  }, [entries, enabled]);

  // the toast belongs to this room visit: it goes when the component does
  useEffect(
    () => () => {
      toastQueue.dismiss(LOBBY_TOAST_ID);
    },
    [],
  );
}
