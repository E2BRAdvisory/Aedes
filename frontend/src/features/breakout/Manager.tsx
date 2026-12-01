import { useId, useRef, useState } from 'react';

import { breakout } from '../../app/services';
import { BreakoutMainRoomIndex, BreakoutMessageMaxLen, type BreakoutMember, type BreakoutRoomView, type BreakoutState } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { useBreakoutStore } from '../../store/breakoutStore';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { HandIcon } from '../../ui/icons';
import { Select, type SelectOption } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { codePoints } from './assign';
import './breakout.css';
import { WARNING_MS, formatRemaining, useRemaining } from './countdown';
import { BreakoutSetup } from './Setup';
import { useBreakoutClockOffset, useBreakoutState } from './useBreakout';

const MAIN = String(BreakoutMainRoomIndex);

/**
 * What a manager sees in the panel: the form that opens a session while there is none, and the rooms of the session while there is one
 * (who is where, who asked for help, move someone, join a room, broadcast a message, close the session). The hub decides who may do what;
 * this only shows what it said and asks. A manager view that came without its lists (a very large snapshot) is asked for again.
 */
export function BreakoutManager() {
  const state = useBreakoutState();
  if (state?.active !== true) return <BreakoutSetup />;
  return <ActiveSession state={state} />;
}

function ActiveSession({ state }: { state: BreakoutState }) {
  const { t, translateError } = useI18n();
  const clockOffset = useBreakoutClockOffset();
  const moving = useBreakoutStore((s) => s.migration.status === 'moving');
  const selfId = useRoomStore((s) => s.selfPeerId);
  const left = useRemaining(state.endsAt, clockOffset);
  const rooms: readonly BreakoutRoomView[] = state.rooms ?? [];
  const mainMembers: readonly BreakoutMember[] = state.mainMembers ?? [];
  const [confirming, setConfirming] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const here = state.room?.index ?? BreakoutMainRoomIndex;

  const options: SelectOption[] = [
    { value: MAIN, label: t('Main room', { ns: 'labels' }) },
    ...rooms.map((r) => ({ value: String(r.index), label: r.name })),
  ];

  const fail = (code: string): void => {
    uiStore.getState().toast('error', translateError(code));
  };
  const move = (peerId: string, name: string, value: string): void => {
    void breakout.move(peerId, Number(value)).then((outcome) => {
      if (!outcome.ok) fail(outcome.code);
      else if (!outcome.value.moved) uiStore.getState().toast('info', t('{{name}} is already there.', { ns: 'toasts', vars: { name } }));
    });
  };
  const joinRoom = (index: number): void => {
    void breakout.join(index).then((outcome) => {
      if (!outcome.ok) fail(outcome.code);
    });
  };
  const refresh = (): void => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    void breakout.refresh().then((outcome) => {
      refreshingRef.current = false;
      setRefreshing(false);
      if (!outcome.ok) fail(outcome.code);
    });
  };

  const member = (m: BreakoutMember) => (
    <li key={m.peerId} className="ae-bo-member">
      <span className="ae-bo-member__name">
        {m.displayName}
        {m.peerId === selfId && <span className="ae-bo-member__tag"> {t('(you)', { ns: 'labels' })}</span>}
        {m.presenter && <span className="ae-bo-member__tag"> {t('presenter', { ns: 'labels' })}</span>}
      </span>
      {m.peerId !== selfId && (
        <Select
          className="ae-bo-member__move"
          label={t('Move {{name}} to', { ns: 'labels', vars: { name: m.displayName } })}
          value=""
          placeholder={t('Move to…', { ns: 'labels' })}
          options={options}
          onValueChange={(value) => {
            move(m.peerId, m.displayName, value);
          }}
        />
      )}
    </li>
  );

  return (
    <div className="ae-bo-active">
      <p className="ae-bo-summary">
        <span>{t('Rooms open: {{count}}', { ns: 'labels', vars: { count: rooms.length } })}</span>
        {left !== null && (
          <span role="timer" aria-live="off" className="ae-bo-summary__time" data-ending={left <= WARNING_MS ? 'true' : undefined}>
            {t('Time left', { ns: 'labels' })}: {formatRemaining(left)}
          </span>
        )}
        {left === null && <span>{t('No time limit', { ns: 'labels' })}</span>}
        <span>{state.allowReturn ? t('Participants may return by themselves', { ns: 'labels' }) : t('Participants cannot return by themselves', { ns: 'labels' })}</span>
      </p>

      {rooms.length === 0 && (
        <div className="ae-bo-loading" role="status">
          <Spinner />
          <span>{t('Loading the rooms…', { ns: 'labels' })}</span>
          <Button size="sm" variant="secondary" loading={refreshing} onClick={refresh}>
            {t('Refresh', { ns: 'buttons' })}
          </Button>
        </div>
      )}

      <ul className="ae-bo-rooms">
        <li className="ae-bo-room">
          <div className="ae-bo-room__head">
            <h3 className="ae-bo-room__name">{t('Main room', { ns: 'labels' })}</h3>
            <Button size="sm" variant="secondary" disabled={moving || here === BreakoutMainRoomIndex} onClick={() => { joinRoom(BreakoutMainRoomIndex); }}>
              {t('Go to main room', { ns: 'buttons' })}
            </Button>
          </div>
          {mainMembers.length === 0 ? <p className="ae-bo-hint">{t('Nobody here.', { ns: 'labels' })}</p> : <ul className="ae-bo-members">{mainMembers.map(member)}</ul>}
        </li>
        {rooms.map((r) => (
          <li key={r.index} className="ae-bo-room" data-help={r.help === undefined ? undefined : 'true'}>
            <div className="ae-bo-room__head">
              <h3 className="ae-bo-room__name">
                {r.name} <span className="ae-bo-room__count">({r.members.length})</span>
              </h3>
              {r.help !== undefined && (
                <span className="ae-bo-room__help">
                  <HandIcon size={14} /> {t('{{name}} asked for help', { ns: 'labels', vars: { name: r.help.peerName } })}
                </span>
              )}
              <Button size="sm" variant="secondary" disabled={moving || here === r.index} onClick={() => { joinRoom(r.index); }}>
                {t('Join', { ns: 'buttons' })}
              </Button>
            </div>
            {r.members.length === 0 ? <p className="ae-bo-hint">{t('Nobody here.', { ns: 'labels' })}</p> : <ul className="ae-bo-members">{r.members.map(member)}</ul>}
          </li>
        ))}
      </ul>

      <Broadcast rooms={rooms} />

      <div className="ae-bo-footer">
        <Button variant="danger" onClick={() => { setConfirming(true); }}>
          {t('Close breakout rooms', { ns: 'buttons' })}
        </Button>
      </div>
      {confirming && (
        <CloseConfirm
          onClose={() => {
            setConfirming(false);
          }}
        />
      )}
    </div>
  );
}

function Broadcast({ rooms }: { rooms: readonly BreakoutRoomView[] }) {
  const { t, translateError } = useI18n();
  const fieldId = useId();
  const [text, setText] = useState('');
  const [target, setTarget] = useState('all');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const trimmed = text.trim();
  const length = codePoints(trimmed);
  const tooLong = length > BreakoutMessageMaxLen;
  const targets: SelectOption[] = [{ value: 'all', label: t('Every room', { ns: 'labels' }) }, { value: MAIN, label: t('Main room', { ns: 'labels' }) }, ...rooms.map((r) => ({ value: String(r.index), label: r.name }))];

  const send = (): void => {
    if (sending.current || trimmed === '' || tooLong) return;
    sending.current = true;
    setBusy(true);
    void (target === 'all' ? breakout.broadcast(trimmed) : breakout.broadcast(trimmed, Number(target))).then((outcome) => {
      sending.current = false;
      setBusy(false);
      if (!outcome.ok) uiStore.getState().toast('error', translateError(outcome.code));
      else {
        setText('');
        uiStore.getState().toast('success', t('Message sent. Participants reached: {{count}}', { ns: 'toasts', vars: { count: outcome.value.delivered } }));
      }
    });
  };

  return (
    <form
      className="ae-bo-broadcast"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <label htmlFor={fieldId} className="ae-bo-field__label">
        {t('Message to the rooms', { ns: 'labels' })}
      </label>
      <textarea
        id={fieldId}
        className="ae-bo-input ae-bo-textarea"
        rows={2}
        value={text}
        aria-invalid={tooLong}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <div className="ae-bo-broadcast__row">
        <Select label={t('Send to', { ns: 'labels' })} value={target} options={targets} onValueChange={setTarget} />
        <span className="ae-bo-hint" data-over={tooLong ? 'true' : undefined}>
          {length}/{BreakoutMessageMaxLen}
        </span>
        <Button type="submit" variant="primary" size="sm" loading={busy} disabled={trimmed === '' || tooLong}>
          {t('Send', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}

/** Closing sends everybody back to the main room: an `alertdialog` whose focus starts on the harmless button. */
function CloseConfirm({ onClose }: { onClose: () => void }) {
  const { t, translateError } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const confirm = (): void => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    void breakout.close().then((outcome) => {
      setBusy(false);
      if (!outcome.ok) uiStore.getState().toast('error', translateError(outcome.code));
      onClose();
    });
  };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={t('Close the breakout rooms?', { ns: 'dialogs' })}
      description={t('Everybody goes back to the main room.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={busy ? () => undefined : onClose}
      initialFocusRef={cancelRef}
      footer={
        <div className="ae-bo-footer">
          <Button ref={cancelRef} variant="secondary" onClick={onClose} disabled={busy}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button variant="danger" loading={busy} onClick={confirm}>
            {t('Close breakout rooms', { ns: 'buttons' })}
          </Button>
        </div>
      }
    />
  );
}
