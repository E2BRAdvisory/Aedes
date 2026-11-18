import { useEffect, useRef } from 'react';

import { ModerationReasonMaxLen, type DenyReason, type KickKind, type LobbyRejectReason } from '../../core/signaling/protocol.gen';
import { isSafeLoginUrl, openLoginPage, restartSession } from '../../app/services';
import { navigate } from '../../app/navigation';
import { useI18n } from '../../i18n/react';
import { useModerationStore, type EndDetail } from '../../store/moderationStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import './moderation.css';

/** Why the room ended for the local user without a denial: kicks (`session.kicked.kind`), 4006, 4007, 4010 shutdown. */
export type EndedReason = KickKind | 'room_closed' | 'superseded' | 'shutdown';
export type EndAction = 'home' | 'login' | 'rejoin' | 'useHere';
export interface EndCopy {
  title: string;
  body: string;
  tone: 'neutral' | 'danger';
  actions: readonly EndAction[];
}

type T = ReturnType<typeof useI18n>['t'];

const assertNever = (value: never): never => {
  throw new Error(`unhandled end state: ${String(value)}`);
};

const RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000;

/** Wait time of a blocked password, clamped: finite and positive, at most 24 h; anything else gets the generic text. */
function blockedBody(retryAfterMs: number | undefined, t: T): string {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return t('Too many wrong passwords. Wait a while before trying again.', { ns: 'dialogs' });
  const minutes = Math.max(1, Math.ceil(Math.min(retryAfterMs, RETRY_AFTER_MAX_MS) / 60000));
  return t('Too many wrong passwords. Try again in {{count}} minute.', { ns: 'dialogs', count: minutes });
}

/**
 * Copy of the screen for a `room.denied` reason (or a lobby rejection). The switch is exhaustive over the generated
 * types: a new reason in the protocol fails the typecheck here. `detail` is a stable code of the server (never shown).
 */
export function deniedCopy(reason: DenyReason | LobbyRejectReason, detail: EndDetail, t: T): EndCopy {
  switch (reason) {
    case 'full':
      return { title: t('This room is full', { ns: 'dialogs' }), body: t('The room has reached its maximum number of participants. Try again later.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'locked': {
      const body =
        detail.detail === 'password_invalid'
          ? t('The password is not correct.', { ns: 'dialogs' })
          : detail.detail === 'password_blocked'
            ? blockedBody(detail.retryAfterMs, t)
            : t('This room is locked with a password.', { ns: 'dialogs' });
      return { title: t('This room is locked', { ns: 'dialogs' }), body, tone: 'neutral', actions: ['home'] };
    }
    case 'join_locked':
      return { title: t('Joining is closed', { ns: 'dialogs' }), body: t('The host has closed this room to new participants.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'banned':
      return { title: t('You cannot join this room', { ns: 'dialogs' }), body: t('You have been banned from this room.', { ns: 'dialogs' }), tone: 'danger', actions: ['home'] };
    case 'not_allowed':
      return { title: t('You are not allowed in this room', { ns: 'dialogs' }), body: t('Your account does not have access to this room.', { ns: 'dialogs' }), tone: 'danger', actions: ['home'] };
    case 'unauthorized':
      return {
        title: t('Sign in to join', { ns: 'dialogs' }),
        body: t('This room requires you to sign in.', { ns: 'dialogs' }),
        tone: 'neutral',
        actions: detail.loginUrl !== undefined && isSafeLoginUrl(detail.loginUrl) ? ['login', 'home'] : ['home'],
      };
    case 'time_limit_reached':
      return { title: t('The time limit was reached', { ns: 'dialogs' }), body: t('This room has reached its time limit.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'invalid_room':
      return { title: t('This room does not exist', { ns: 'dialogs' }), body: t('Check the link or create a new room.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'rejected':
      return { title: t('The host did not let you in', { ns: 'dialogs' }), body: t('Your request to join was declined.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'timeout':
      return { title: t('Nobody let you in', { ns: 'dialogs' }), body: t('The waiting time ran out before the host answered.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'room_closed':
      return { title: t('This room is closed', { ns: 'dialogs' }), body: t('The room ended while you were waiting.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    default:
      return assertNever(reason);
  }
}

/** Copy of the screen for the end of a session (`session.kicked` kinds, close 4006, 4007, shutdown). Exhaustive. */
export function endedCopy(reason: EndedReason, detail: EndDetail, t: T): EndCopy {
  const by = detail.byName !== undefined && detail.byName !== '' ? detail.byName : null;
  switch (reason) {
    case 'kick':
      return {
        title: t('You were removed from the room', { ns: 'dialogs' }),
        body: by !== null ? t('{{name}} removed you from the room.', { ns: 'dialogs', vars: { name: by } }) : t('A moderator removed you from the room.', { ns: 'dialogs' }),
        tone: 'danger',
        actions: ['home'],
      };
    case 'ban':
      return {
        title: t('You were banned from the room', { ns: 'dialogs' }),
        body: by !== null ? t('{{name}} banned you from the room.', { ns: 'dialogs', vars: { name: by } }) : t('A moderator banned you from the room.', { ns: 'dialogs' }),
        tone: 'danger',
        actions: ['home'],
      };
    case 'eject_all':
      return {
        title: t('The room was cleared', { ns: 'dialogs' }),
        body: by !== null ? t('{{name}} removed everyone from the room.', { ns: 'dialogs', vars: { name: by } }) : t('A moderator removed everyone from the room.', { ns: 'dialogs' }),
        tone: 'danger',
        actions: ['home'],
      };
    case 'duplicate':
      return { title: t('Signed in elsewhere', { ns: 'dialogs' }), body: t('You joined this room from another tab or device, so this session ended.', { ns: 'dialogs' }), tone: 'neutral', actions: ['home'] };
    case 'room_closed':
      return { title: t('The room has ended', { ns: 'dialogs' }), body: t('This room was closed. You can join again with a new session.', { ns: 'dialogs' }), tone: 'neutral', actions: ['rejoin', 'home'] };
    case 'superseded':
      return { title: t('Session opened elsewhere', { ns: 'dialogs' }), body: t('Another tab or device took over this session. Use it here to continue in this tab.', { ns: 'dialogs' }), tone: 'neutral', actions: ['useHere', 'home'] };
    case 'shutdown':
      return { title: t('Disconnected', { ns: 'dialogs' }), body: t('The connection to the server ended.', { ns: 'dialogs' }), tone: 'neutral', actions: ['rejoin', 'home'] };
    default:
      return assertNever(reason);
  }
}

/** First `max` code points of server text (a hostile or buggy server cannot make the screen unbounded). */
const clip = (s: string, max: number): string => {
  const points = Array.from(s);
  return points.length > max ? `${points.slice(0, max).join('')}…` : s;
};

export interface EndStateProps {
  copy: EndCopy;
  /** Moderator's reason of a kick, plain text. */
  reason?: string | undefined;
  loginUrl?: string | undefined;
}

/** One end-state screen: heading (focused on mount), text, and the actions of `copy.actions`. Text only, never HTML. */
export function EndStateView({ copy, reason, loginUrl }: EndStateProps) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const rejoin = () => {
    if (!restartSession()) window.location.reload();
  };
  return (
    <main id="main" className="ae-endstate" data-tone={copy.tone}>
      <h1 ref={heading} tabIndex={-1} className="ae-endstate__title">
        {copy.title}
      </h1>
      <p className="ae-endstate__body">{copy.body}</p>
      {reason !== undefined && reason !== '' && (
        <p className="ae-endstate__body">{t('Reason: {{reason}}', { ns: 'dialogs', vars: { reason: clip(reason, ModerationReasonMaxLen) } })}</p>
      )}
      <div className="ae-endstate__actions">
        {copy.actions.map((action) => {
          switch (action) {
            case 'login':
              return (
                <Button
                  key={action}
                  variant="primary"
                  onClick={() => {
                    openLoginPage(loginUrl);
                  }}
                >
                  {t('Sign in', { ns: 'buttons' })}
                </Button>
              );
            case 'useHere':
              return (
                <Button key={action} variant="primary" onClick={rejoin}>
                  {t('Use here', { ns: 'buttons' })}
                </Button>
              );
            case 'rejoin':
              return (
                <Button key={action} variant="primary" onClick={rejoin}>
                  {t('Join again', { ns: 'buttons' })}
                </Button>
              );
            case 'home':
              return (
                <Button
                  key={action}
                  variant={copy.actions.length === 1 ? 'primary' : 'secondary'}
                  onClick={() => {
                    navigate('/');
                  }}
                >
                  {t('Back to start', { ns: 'buttons' })}
                </Button>
              );
          }
        })}
      </div>
    </main>
  );
}

/**
 * The end state of the current room connection, from the stores: renders the denial screen when the join was refused,
 * the end screen when the session ended, and nothing otherwise (the caller keeps showing the room).
 */
export function EndState() {
  const { t } = useI18n();
  const connection = useRoomStore((s) => s.connection);
  const denied = useRoomStore((s) => s.deniedReason);
  const ended = useRoomStore((s) => s.endedReason);
  const detail = useModerationStore((s) => s.end);
  const info: EndDetail = detail ?? {};
  if (connection === 'denied' && denied !== null) return <EndStateView copy={deniedCopy(denied, info, t)} loginUrl={info.loginUrl} />;
  if (connection === 'ended' && ended !== null) {
    const kickLike = ended === 'kick' || ended === 'ban' || ended === 'eject_all';
    return <EndStateView copy={endedCopy(ended, info, t)} reason={kickLike ? info.reason : undefined} />;
  }
  return null;
}

/** True while the room connection is in a state that `EndState` renders. */
export function useHasEndState(): boolean {
  const connection = useRoomStore((s) => s.connection);
  const denied = useRoomStore((s) => s.deniedReason);
  const ended = useRoomStore((s) => s.endedReason);
  return (connection === 'denied' && denied !== null) || (connection === 'ended' && ended !== null);
}
