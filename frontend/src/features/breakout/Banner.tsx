import { useEffect, useRef, useState } from 'react';

import { breakout } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { breakoutStore, useBreakoutStore } from '../../store/breakoutStore';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { HandIcon, UsersIcon, XIcon } from '../../ui/icons';
import { Spinner } from '../../ui/Spinner';
import './breakout.css';
import { WARNING_MS, formatRemaining, useRemaining } from './countdown';
import { PANEL_BREAKOUT } from './constants';

/**
 * The strip of the breakout session, at the top of the Spatium zone: where the user is, how long the session lasts, and what they can
 * do from here (go back to the main room, ask the presenters for help, open the manager). It also carries what other participants send
 * (a broadcast message, a request for help addressed to the managers) and the move in progress.
 *
 * The strip sits inside a polite live region that is always mounted (an empty block has no height): the room, the move and the messages
 * are announced when they appear; the countdown is a `timer` (not live) so that it does not talk every second, and turns Terracotta,
 * with its words, for the last minute. Names and messages come from other participants: rendered as text only.
 */
export function BreakoutBanner() {
  const { t, translateError } = useI18n();
  const view = useRoomStore((s) => s.breakout);
  const migration = useBreakoutStore((s) => s.migration);
  const messages = useBreakoutStore((s) => s.messages);
  const help = useBreakoutStore((s) => s.help);
  const warning = useBreakoutStore((s) => s.warning);
  const [busy, setBusy] = useState<'return' | 'help' | null>(null);
  const busyRef = useRef<'return' | 'help' | null>(null); // the guard: a second click before the re-render must not send a second request

  const state = view.state;
  const active = state?.active === true;
  const left = useRemaining(active ? state.endsAt : undefined, view.clockOffset);
  const ending = active && ((left !== null && left <= WARNING_MS) || (warning !== null && warning.endsAt === state.endsAt));
  const moving = migration.status === 'moving';
  // the button that started a move ("Return to main room") is gone when the move is over: keyboard focus must not fall to the page
  const wasMoving = useRef(false);
  useEffect(() => {
    if (wasMoving.current && !moving) {
      const focused = document.activeElement;
      if (focused === null || focused === document.body) document.getElementById('main')?.focus();
    }
    wasMoving.current = moving;
  }, [moving]);
  const manager = state?.isManager === true;
  const inRoom = state?.room !== undefined && !state.isMain;

  const run = (kind: 'return' | 'help'): void => {
    if (busyRef.current !== null) return;
    busyRef.current = kind;
    setBusy(kind);
    const done = kind === 'return' ? breakout.returnToMain() : breakout.help();
    void done.then((outcome) => {
      busyRef.current = null;
      setBusy(null);
      if (!outcome.ok) uiStore.getState().toast('error', translateError(outcome.code));
      else if (kind === 'help') uiStore.getState().toast('success', t('Your request was sent to the presenters.', { ns: 'toasts' }));
    });
  };

  return (
    <div role="status" className="ae-bo">
      {moving && (
        <p className="ae-bo__moving">
          <Spinner />
          <span>{migration.roomName === null ? t('Moving to the other room…', { ns: 'labels' }) : t('Moving to {{name}}…', { ns: 'labels', vars: { name: migration.roomName } })}</span>
        </p>
      )}
      {active && (
        <div className="ae-bo-banner" data-ending={ending ? 'true' : undefined}>
          <UsersIcon className="ae-bo-banner__icon" size={16} />
          <span className="ae-bo-banner__room">
            {inRoom ? t('Breakout room: {{name}}', { ns: 'labels', vars: { name: state.room?.name ?? '' } }) : t('Breakout rooms are open', { ns: 'labels' })}
          </span>
          {left !== null && (
            <span role="timer" aria-live="off" className="ae-bo-banner__time">
              {ending && <span className="ae-bo-banner__ending">{t('Ending soon', { ns: 'labels' })} </span>}
              {formatRemaining(left)}
            </span>
          )}
          <span className="ae-bo-banner__actions" aria-live="off">
            {inRoom && (state.allowReturn || manager) && (
              <Button size="sm" variant="secondary" loading={busy === 'return'} disabled={moving} onClick={() => { run('return'); }}>
                {t('Return to main room', { ns: 'buttons' })}
              </Button>
            )}
            {inRoom && !manager && (
              <Button size="sm" variant="secondary" startIcon={<HandIcon size={14} />} loading={busy === 'help'} disabled={moving || state.helpRequested} onClick={() => { run('help'); }}>
                {state.helpRequested ? t('Help requested', { ns: 'buttons' }) : t('Ask for help', { ns: 'buttons' })}
              </Button>
            )}
            {manager && (
              <Button size="sm" variant="secondary" onClick={() => { uiStore.getState().open(PANEL_BREAKOUT); }}>
                {t('Manage rooms', { ns: 'buttons' })}
              </Button>
            )}
          </span>
        </div>
      )}
      {manager &&
        help.map((h) => (
          <div key={h.id} className="ae-bo-note" data-kind="help">
            <HandIcon className="ae-bo-note__icon" size={16} />
            <p className="ae-bo-note__text">{t('{{name}} asked for help in {{room}}.', { ns: 'labels', vars: { name: h.peerName, room: h.roomName } })}</p>
            <span className="ae-bo-note__actions" aria-live="off">
              <Button
                size="sm"
                variant="secondary"
                disabled={moving}
                onClick={() => {
                  void breakout.join(h.roomIndex).then((outcome) => {
                    if (!outcome.ok) uiStore.getState().toast('error', translateError(outcome.code));
                  });
                  breakoutStore.getState().dismissHelp(h.id);
                }}
              >
                {t('Join room', { ns: 'buttons' })}
              </Button>
              <IconButton
                label={t('Dismiss', { ns: 'buttons' })}
                icon={<XIcon />}
                size="sm"
                onClick={() => {
                  breakoutStore.getState().dismissHelp(h.id);
                }}
              />
            </span>
          </div>
        ))}
      {messages.map((m) => (
        <div key={m.id} className="ae-bo-note" data-kind="message">
          <p className="ae-bo-note__text">
            <span className="ae-bo-note__from">{t('Message from {{name}}', { ns: 'labels', vars: { name: m.fromName } })}</span>
            <span className="ae-bo-note__body">{m.message}</span>
          </p>
          <span className="ae-bo-note__actions" aria-live="off">
            <IconButton
              label={t('Dismiss', { ns: 'buttons' })}
              icon={<XIcon />}
              size="sm"
              onClick={() => {
                breakoutStore.getState().dismissMessage(m.id);
              }}
            />
          </span>
        </div>
      ))}
    </div>
  );
}
