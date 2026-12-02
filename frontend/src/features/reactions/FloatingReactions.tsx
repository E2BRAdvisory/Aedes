import { useEffect } from 'react';

import { useI18n } from '../../i18n/react';
import { chatStore, useChatStore } from '../../store/chatStore';
import { announce } from '../../ui/announcer';
import { playSound } from '../../ui/sounds';
import { peerNameNow, selfIdNow } from '../tabularium/chat/names';
import './reactions.css';

/** A reaction floats for this long, then it is dropped (the CSS animation is shorter; reduced motion shows it still for the same time). */
export const BURST_LIFETIME_MS = 3600;
/** Distinct horizontal lanes (CSS classes `ae-burst--x0..x5`). */
const LANES = 6;

/**
 * The floating reactions over the Spatium: one emoji per `chat.room_emoji` (own included: the server echoes it), the emoji tone, and a
 * polite announcement for the people who cannot see the animation ("Ada reacted with ..."). It only reads `chatStore.bursts`; each burst
 * removes itself after `BURST_LIFETIME_MS`, and the timers go with the component. `pointer-events: none`: nothing is covered.
 */
export function FloatingReactions() {
  const { t } = useI18n();
  const bursts = useChatStore((s) => s.bursts);

  useEffect(() => {
    let lastId = chatStore.getState().bursts.at(-1)?.id ?? 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const off = chatStore.subscribe((state) => {
      for (const b of state.bursts) {
        if (b.id <= lastId) continue;
        lastId = b.id;
        void playSound('emoji');
        const name = b.from === selfIdNow() ? t('You', { ns: 'labels' }) : (peerNameNow(b.from) ?? t('A participant', { ns: 'labels' }));
        announce(t('{{name}} reacted with {{emoji}}', { ns: 'toasts', vars: { name, emoji: b.emoji } }));
        const timer = setTimeout(() => {
          timers.delete(timer);
          chatStore.getState().dropBurst(b.id);
        }, BURST_LIFETIME_MS);
        timers.add(timer);
      }
    });
    return () => {
      off();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, [t]);

  if (bursts.length === 0) return null;
  return (
    <div className="ae-burst-layer" aria-hidden="true">
      {bursts.map((b) => (
        <span key={b.id} className={`ae-burst ae-burst--x${String(b.id % LANES)}`}>
          {b.emoji}
        </span>
      ))}
    </div>
  );
}
