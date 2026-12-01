import { useId, useMemo, useRef, useState } from 'react';

import { breakout } from '../../app/services';
import { BreakoutDurationMaxMinutes, BreakoutRoomNameMaxLen, BreakoutAssignmentsMax } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { Select, type SelectOption } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import { clampRoomCount, pruneAssignments, resizeNames, setupProblems, shuffleAssignments } from './assign';
import { useAssignablePeers, useBreakoutMaxRooms } from './useBreakout';

const STAY = '-1';

/**
 * Opens a session: how many rooms, what they are called, for how long, whether people may come back by themselves, and who goes where
 * (a manual assignment, or a shuffle). Whoever is not assigned stays in the main room with a ticket for it. Names of participants are
 * text from other participants: rendered as text. Mounted only while the panel is open, so nothing typed outlives it.
 */
export function BreakoutSetup({ random }: { random?: () => number }) {
  const { t, translateError } = useI18n();
  const max = useBreakoutMaxRooms();
  const peers = useAssignablePeers();
  const roomsId = useId();
  const durationId = useId();
  const hintId = useId();
  const [count, setCount] = useState(() => clampRoomCount(2, max));
  // what is typed in the field: it may be empty or half typed, and only a whole number of rooms changes the setup
  const [countText, setCountText] = useState(() => String(clampRoomCount(2, max)));
  const roomLabel = (i: number): string => t('Room {{n}}', { ns: 'labels', vars: { n: i + 1 } });
  const [names, setNames] = useState<string[]>(() => resizeNames([], clampRoomCount(2, max), roomLabel));
  const [duration, setDuration] = useState(30);
  const [allowReturn, setAllowReturn] = useState(true);
  const [assignments, setAssignments] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false); // the guard: a second submit before the re-render must not open a second session

  const problems = useMemo(() => setupProblems(names, duration, max), [names, duration, max]);
  const roomOptions: SelectOption[] = useMemo(
    () => [
      { value: STAY, label: t('Stay in the main room', { ns: 'labels' }) },
      ...names.map((n, i) => ({ value: String(i), label: n.trim() === '' ? t('Room {{n}}', { ns: 'labels', vars: { n: i + 1 } }) : n.trim() })),
    ],
    [names, t],
  );
  const assigned = Object.keys(assignments).filter((id) => peers.some((p) => p.id === id)).length;
  const tooMany = assigned >= BreakoutAssignmentsMax;

  const changeCount = (next: number): void => {
    const n = clampRoomCount(next, max);
    setCount(n);
    setNames((current) => resizeNames(current, n, roomLabel));
    setAssignments((current) => pruneAssignments(current, n));
  };

  const open = (): void => {
    if (sending.current || problems.length > 0) return;
    sending.current = true;
    setBusy(true);
    // only people who are still here are assigned (the hub ignores the others and says so)
    const here = new Set(peers.map((p) => p.id));
    const live = Object.fromEntries(Object.entries(assignments).filter(([id]) => here.has(id)));
    void breakout
      .open({ rooms: names.map((n) => n.trim()), durationMin: duration, allowReturn, assignments: live })
      .then((outcome) => {
        sending.current = false;
        setBusy(false);
        if (!outcome.ok) uiStore.getState().toast('error', translateError(outcome.code));
        else if ((outcome.value.skipped?.length ?? 0) > 0) uiStore.getState().toast('warn', t('Some participants had left and were not assigned: {{count}}', { ns: 'toasts', vars: { count: outcome.value.skipped?.length ?? 0 } }));
      });
  };

  return (
    <form
      className="ae-bo-setup"
      onSubmit={(e) => {
        e.preventDefault();
        open();
      }}
    >
      <div className="ae-bo-field">
        <label htmlFor={roomsId} className="ae-bo-field__label">
          {t('Number of rooms', { ns: 'labels' })}
        </label>
        <input
          id={roomsId}
          type="number"
          inputMode="numeric"
          className="ae-bo-input ae-bo-input--short"
          min={1}
          max={max}
          step={1}
          value={countText}
          aria-invalid={problems.includes('rooms')}
          onChange={(e) => {
            setCountText(e.target.value);
            const n = e.target.valueAsNumber;
            if (Number.isInteger(n) && n >= 1) changeCount(n);
          }}
          onBlur={() => {
            setCountText(String(count)); // back to the number of rooms that is in force
          }}
        />
      </div>

      <fieldset className="ae-bo-fieldset">
        <legend className="ae-bo-field__label">{t('Room names', { ns: 'labels' })}</legend>
        <ul className="ae-bo-names">
          {names.map((name, i) => (
            <li key={i}>
              <input
                type="text"
                className="ae-bo-input"
                value={name}
                maxLength={BreakoutRoomNameMaxLen}
                autoComplete="off"
                aria-label={t('Name of room {{n}}', { ns: 'labels', vars: { n: i + 1 } })}
                aria-invalid={name.trim() === ''}
                onChange={(e) => {
                  setNames((current) => current.map((n, k) => (k === i ? e.target.value : n)));
                }}
              />
            </li>
          ))}
        </ul>
        {problems.includes('names') && (
          <span role="alert" className="ae-bo-error">
            {t('Every room needs a name of up to {{max}} characters.', { ns: 'labels', vars: { max: BreakoutRoomNameMaxLen } })}
          </span>
        )}
      </fieldset>

      <div className="ae-bo-field">
        <label htmlFor={durationId} className="ae-bo-field__label">
          {t('Duration in minutes', { ns: 'labels' })}
        </label>
        <input
          id={durationId}
          type="number"
          inputMode="numeric"
          className="ae-bo-input ae-bo-input--short"
          min={0}
          max={BreakoutDurationMaxMinutes}
          step={1}
          value={Number.isNaN(duration) ? '' : duration}
          aria-describedby={hintId}
          aria-invalid={problems.includes('duration')}
          onChange={(e) => {
            setDuration(e.target.valueAsNumber);
          }}
        />
        <span id={hintId} className="ae-bo-hint">
          {t('0 means no time limit. The maximum is {{max}}.', { ns: 'labels', vars: { max: BreakoutDurationMaxMinutes } })}
        </span>
        {problems.includes('duration') && (
          <span role="alert" className="ae-bo-error">
            {t('Enter a whole number of minutes between 0 and {{max}}.', { ns: 'labels', vars: { max: BreakoutDurationMaxMinutes } })}
          </span>
        )}
      </div>

      <Switch checked={allowReturn} onCheckedChange={setAllowReturn} label={t('Participants may return to the main room by themselves', { ns: 'labels' })} />

      <fieldset className="ae-bo-fieldset">
        <legend className="ae-bo-field__label">{t('Who goes where', { ns: 'labels' })}</legend>
        <div className="ae-bo-assign-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={peers.length === 0}
            onClick={() => {
              setAssignments(shuffleAssignments(peers.map((p) => p.id), count, random));
            }}
          >
            {t('Shuffle', { ns: 'buttons' })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={assigned === 0}
            onClick={() => {
              setAssignments({});
            }}
          >
            {t('Clear assignments', { ns: 'buttons' })}
          </Button>
        </div>
        {peers.length === 0 ? (
          <p className="ae-bo-hint">{t('Nobody else is in the room yet. They can still be moved once the rooms are open.', { ns: 'labels' })}</p>
        ) : (
          <ul className="ae-bo-assign">
            {peers.map((p) => (
              <li key={p.id} className="ae-bo-assign__row">
                <span className="ae-bo-assign__name">{p.name}</span>
                <Select
                  label={t('Room for {{name}}', { ns: 'labels', vars: { name: p.name } })}
                  value={String(assignments[p.id] ?? -1)}
                  options={roomOptions.map((o) => (tooMany && o.value !== STAY && assignments[p.id] === undefined ? { ...o, disabled: true } : o))}
                  onValueChange={(value) => {
                    setAssignments((current) => {
                      const others = Object.fromEntries(Object.entries(current).filter(([id]) => id !== p.id));
                      return value === STAY ? others : { ...others, [p.id]: Number(value) };
                    });
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      <div className="ae-bo-footer">
        <Button type="submit" variant="primary" loading={busy} disabled={problems.length > 0}>
          {t('Open breakout rooms', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}
