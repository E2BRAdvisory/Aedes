import { lobby, type LobbyOutcome } from '../../app/services';
import type { UseI18n } from '../../i18n/react';
import { toastQueue } from '../../ui/toastQueue';

/** The translation helpers a runner needs (from `useI18n()`). */
export type Tools = Pick<UseI18n, 't' | 'translateError'>;

/**
 * Requests in flight, by key: a second click while one is pending is ignored (the server rate-limits the lobby). The value holds the
 * callbacks of everybody who asked for the same key meanwhile (a panel closed and opened again): they run when the request settles.
 */
const inFlight = new Map<string, (() => void)[]>();

/** `true` while the request of this key is pending. */
export const isPending = (key: string): boolean => inFlight.has(key);

/** Keys of the requests pending now. */
export const pendingKeys = (): string[] => [...inFlight.keys()];

/** Runs `done` when the pending request of `key` settles (at once when none is pending). Returns a function that withdraws the callback. */
export function whenSettled(key: string, done: () => void): () => void {
  const waiting = inFlight.get(key);
  if (waiting === undefined) {
    done();
    return () => undefined;
  }
  waiting.push(done);
  return () => {
    const at = waiting.indexOf(done);
    if (at >= 0) waiting.splice(at, 1);
  };
}

interface Report {
  kind: 'success' | 'warning' | 'info';
  message: string;
}

/**
 * Runs `send` once per key and tells the outcome in a toast: success only after the server's ack, otherwise the stable error code
 * translated. Resolves to the outcome, or `null` when the same request was already pending. `gone` is the text for a waiter the hub
 * no longer finds in the lobby (somebody else answered first): it is not an error of the presenter.
 */
export async function runLobby(
  key: string,
  send: () => Promise<LobbyOutcome>,
  report: (outcome: Extract<LobbyOutcome, { ok: true }>) => Report,
  tools: Tools,
  gone?: string,
  onSettled?: () => void,
): Promise<LobbyOutcome | null> {
  const waiting = inFlight.get(key);
  if (waiting !== undefined) {
    // the same request is already pending (this panel was closed and opened again): the caller's busy mark ends with that request
    if (onSettled !== undefined) waiting.push(onSettled);
    return null;
  }
  const mine: (() => void)[] = onSettled === undefined ? [] : [onSettled];
  inFlight.set(key, mine);
  try {
    let outcome: LobbyOutcome;
    try {
      outcome = await send();
    } catch {
      outcome = { ok: false, code: 'client.disconnected' };
    }
    if (outcome.ok) toastQueue.push(report(outcome));
    else if (outcome.code === 'room.not_in_lobby' && gone !== undefined) toastQueue.push({ kind: 'info', message: gone });
    else toastQueue.push({ kind: 'error', message: tools.translateError(outcome.code) });
    return outcome;
  } finally {
    inFlight.delete(key);
    for (const done of mine) done();
  }
}

export function admit(peerId: string, name: string, tools: Tools, onSettled?: () => void): Promise<LobbyOutcome | null> {
  const { t } = tools;
  return runLobby(
    `accept:${peerId}`,
    () => lobby.accept(peerId),
    (o) =>
      o.changed === false
        ? { kind: 'warning', message: t('{{name}} could not be let in', { ns: 'toasts', vars: { name } }) }
        : { kind: 'success', message: t('{{name}} was let in', { ns: 'toasts', vars: { name } }) },
    tools,
    t('{{name}} is no longer waiting', { ns: 'toasts', vars: { name } }),
    onSettled,
  );
}

export function decline(peerId: string, name: string, tools: Tools, onSettled?: () => void): Promise<LobbyOutcome | null> {
  const { t } = tools;
  return runLobby(
    `reject:${peerId}`,
    () => lobby.reject(peerId),
    () => ({ kind: 'success', message: t('{{name}} was declined', { ns: 'toasts', vars: { name } }) }),
    tools,
    t('{{name}} is no longer waiting', { ns: 'toasts', vars: { name } }),
    onSettled,
  );
}

export function admitAll(tools: Tools, onSettled?: () => void): Promise<LobbyOutcome | null> {
  const { t } = tools;
  return runLobby(
    'acceptAll',
    () => lobby.acceptAll(),
    (o) => (o.count === 0 ? { kind: 'info', message: t('Nobody was waiting', { ns: 'toasts' }) } : { kind: 'success', message: t('Everyone waiting was let in', { ns: 'toasts' }) }),
    tools,
    undefined,
    onSettled,
  );
}

export function declineAll(tools: Tools, onSettled?: () => void): Promise<LobbyOutcome | null> {
  const { t } = tools;
  return runLobby(
    'rejectAll',
    () => lobby.rejectAll(),
    (o) => (o.count === 0 ? { kind: 'info', message: t('Nobody was waiting', { ns: 'toasts' }) } : { kind: 'success', message: t('Everyone waiting was declined', { ns: 'toasts' }) }),
    tools,
    undefined,
    onSettled,
  );
}

export function setLobby(enabled: boolean, tools: Tools, onSettled?: () => void): Promise<LobbyOutcome | null> {
  const { t } = tools;
  return runLobby(
    'set',
    () => lobby.setEnabled(enabled),
    () => ({ kind: 'success', message: enabled ? t('The lobby is on', { ns: 'toasts' }) : t('The lobby is off', { ns: 'toasts' }) }),
    tools,
    undefined,
    onSettled,
  );
}
