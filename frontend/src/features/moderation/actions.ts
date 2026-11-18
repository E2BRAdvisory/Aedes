import { moderation, type ModerationOutcome } from '../../app/services';
import type { UseI18n } from '../../i18n/react';
import { toastQueue } from '../../ui/toastQueue';

/** The translation helpers a runner needs (from `useI18n()`). */
export type Tools = Pick<UseI18n, 't' | 'translateError'>;

export type RoomWideAction = 'muteAll' | 'hideAll' | 'stopScreenAll';

/** Requests in flight, by key: a second click while one is pending is ignored (the server rate-limits moderation). */
const inFlight = new Set<string>();

/**
 * Runs `send` once per key and reports the outcome as a toast: success only after the server's ack, otherwise the
 * stable error code translated (a refusal, `client.timeout` or `client.disconnected`). Resolves to the outcome, or
 * `null` when the same request was already pending.
 */
export async function runOnce(key: string, send: () => Promise<ModerationOutcome>, success: (o: Extract<ModerationOutcome, { ok: true }>) => { kind: 'success' | 'warning'; message: string }, tools: Tools): Promise<ModerationOutcome | null> {
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  try {
    let outcome: ModerationOutcome;
    try {
      outcome = await send();
    } catch {
      outcome = { ok: false, code: 'client.disconnected' };
    }
    if (outcome.ok) {
      const s = success(outcome);
      toastQueue.push({ kind: s.kind, message: s.message });
    } else {
      toastQueue.push({ kind: 'error', message: tools.translateError(outcome.code) });
    }
    return outcome;
  } finally {
    inFlight.delete(key);
  }
}

export function muteOne(peerId: string, name: string, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce(`mute:${peerId}`, () => moderation.mute(peerId), () => ({ kind: 'success', message: t('Muted {{name}}', { ns: 'toasts', vars: { name } }) }), tools);
}
export function hideOne(peerId: string, name: string, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce(`hide:${peerId}`, () => moderation.hide(peerId), () => ({ kind: 'success', message: t('Turned off the camera of {{name}}', { ns: 'toasts', vars: { name } }) }), tools);
}
export function stopScreenOne(peerId: string, name: string, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce(`stop:${peerId}`, () => moderation.stopScreen(peerId), () => ({ kind: 'success', message: t('Stopped the screen share of {{name}}', { ns: 'toasts', vars: { name } }) }), tools);
}
export function kickOne(peerId: string, name: string, reason: string | undefined, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce(`kick:${peerId}`, () => moderation.kick(peerId, reason), () => ({ kind: 'success', message: t('Removed {{name}} from the room', { ns: 'toasts', vars: { name } }) }), tools);
}
export function banOne(peerId: string, name: string, reason: string | undefined, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce(
    `ban:${peerId}`,
    () => moderation.ban(peerId, reason),
    (o) =>
      o.banned === false
        ? { kind: 'warning', message: t('{{name}} was removed but cannot be banned', { ns: 'toasts', vars: { name } }) }
        : { kind: 'success', message: t('Banned {{name}}', { ns: 'toasts', vars: { name } }) },
    tools,
  );
}
export function roomWide(action: RoomWideAction, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  switch (action) {
    case 'muteAll':
      return runOnce('muteAll', () => moderation.mute(), () => ({ kind: 'success', message: t('Muted everyone', { ns: 'toasts' }) }), tools);
    case 'hideAll':
      return runOnce('hideAll', () => moderation.hide(), () => ({ kind: 'success', message: t('Turned off every camera', { ns: 'toasts' }) }), tools);
    case 'stopScreenAll':
      return runOnce('stopScreenAll', () => moderation.stopScreen(), () => ({ kind: 'success', message: t('Stopped every screen share', { ns: 'toasts' }) }), tools);
  }
}
export function ejectAll(reason: string | undefined, tools: Tools): Promise<ModerationOutcome | null> {
  const { t } = tools;
  return runOnce('ejectAll', () => moderation.ejectAll(reason), () => ({ kind: 'success', message: t('Removed everyone from the room', { ns: 'toasts' }) }), tools);
}
