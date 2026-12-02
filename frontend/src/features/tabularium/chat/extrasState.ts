import { useSyncExternalStore } from 'react';

import { getChatExtras, subscribeChatEngine, type ExtraOutcome } from '../../../app/services';
import { useButtonFlag } from '../../../app/features';
import { useRoomStore } from '../../../store/roomStore';
import { toastQueue } from '../../../ui/toastQueue';
import type { TranslateOptions } from '../../../i18n';

/**
 * What the server has said about the chat extras during this room visit (P5-T03): a `gif.disabled` / `translate.disabled` /
 * `ai.disabled` / `ai.capability_disabled` answer hides the matching controls for the rest of the visit (the welcome said they were
 * on, the capability was switched off since). Keyed by the extras object of the visit: the next visit starts clean.
 */
export type Extra = 'gif' | 'translate';

const gone = new WeakMap<object, Set<Extra>>();
const listeners = new Set<() => void>();

export function markExtraUnavailable(extra: Extra): void {
  const key = getChatExtras();
  const set = gone.get(key) ?? new Set<Extra>();
  if (set.has(extra)) return;
  set.add(extra);
  gone.set(key, set);
  for (const l of [...listeners]) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const off = subscribeChatEngine(listener);
  return () => {
    listeners.delete(listener);
    off();
  };
}

const isGone = (extra: Extra): boolean => gone.get(getChatExtras())?.has(extra) === true;

/** The GIF picker is offered: the operator's button flag, the server feature, and no `disabled` answer yet. */
export function useGifAvailable(): boolean {
  const flag = useButtonFlag('chat', 'gif');
  const feature = useRoomStore((s) => s.serverInfo?.features.gifSearch === true);
  const hidden = useSyncExternalStore(subscribe, () => isGone('gif'));
  return flag && feature && !hidden;
}

/** Translation is offered. */
export function useTranslationAvailable(): boolean {
  const flag = useButtonFlag('chat', 'translate');
  const translation = useRoomStore((s) => s.serverInfo?.features.translation);
  const feature = translation?.enabled === true;
  const hidden = useSyncExternalStore(subscribe, () => isGone('translate'));
  return flag && feature && !hidden;
}

/** The message menu offers "Translate": translation is on and the server announced at least one language. */
export function useMessageTranslation(): boolean {
  const available = useTranslationAvailable();
  const translation = useRoomStore((s) => s.serverInfo?.features.translation);
  return available && (translation?.languages.length ?? 0) > 0;
}

export type Translator = (key: string, options?: TranslateOptions) => string;

/**
 * Tells the person what a failed call means. `disabled` hides the controls (no text: they vanish); a rate refusal is a toast with the
 * retry time; anything else is a short toast. Returns true when the call worked.
 */
export function reportExtra<T>(outcome: ExtraOutcome<T>, extra: Extra, t: Translator): outcome is { ok: true; value: T } {
  if (outcome.ok) return true;
  if (outcome.reason === 'disabled') {
    markExtraUnavailable(extra);
    return false;
  }
  if (outcome.reason === 'rate') {
    const seconds = outcome.retryAfterMs === null ? null : Math.max(1, Math.ceil(outcome.retryAfterMs / 1000));
    toastQueue.push({
      id: `chat-${extra}-rate`,
      kind: 'warning',
      message:
        seconds === null
          ? t('Too many requests. Try again in a moment.', { ns: 'toasts' })
          : t('Too many requests. Try again in {{seconds}} s.', { ns: 'toasts', vars: { seconds } }),
    });
    return false;
  }
  toastQueue.push({
    id: `chat-${extra}-failed`,
    kind: 'error',
    message: extra === 'gif' ? t('GIFs could not be loaded. Try again.', { ns: 'toasts' }) : t('The text could not be translated. Try again.', { ns: 'toasts' }),
  });
  return false;
}
