import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PollsApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { PlusIcon } from '../../ui';
import './polls.css';
import { PollCard } from './PollCard';
import { PollForm } from './PollForm';
import { usePollLimits } from './usePollLimits';

export interface PollsPanelProps {
  /** Poll commands; the registered ones by default. Test seam. */
  api?: PollsApi;
}

/**
 * The polls of the room: "New poll" (the form opens above the list), then the polls newest first. The list is `collabStore.polls`, so it is
 * the snapshot of `room.joined` for a late joiner and follows `poll.update` / `poll.deleted` live. The button is off while the room holds
 * its maximum (`limits.pollMaxPerRoom`) with the reason next to it. The focus goes to the question when the form opens and back to
 * "New poll" when it closes.
 */
export function PollsPanel({ api }: PollsPanelProps) {
  const { t } = useI18n();
  const polls = useCollabStore((s) => s.polls);
  const role = useRoomStore((s) => s.role);
  const limits = usePollLimits();
  const [composing, setComposing] = useState(false);
  const newRef = useRef<HTMLButtonElement>(null);
  const wasComposing = useRef(false);
  const ordered = useMemo(() => [...polls].reverse(), [polls]);
  const full = polls.length >= limits.perRoom;

  useEffect(() => {
    if (!composing && wasComposing.current) newRef.current?.focus();
    wasComposing.current = composing;
  }, [composing]);

  const closeForm = useCallback(() => {
    setComposing(false);
  }, []);

  return (
    <section className="ae-polls" aria-label={t('Polls', { ns: 'labels' })}>
      <div className="ae-polls__bar">
        <p className="ae-polls__count">{t('{{count}} polls', { ns: 'labels', count: polls.length })}</p>
        {!composing && (
          <Button
            ref={newRef}
            variant="primary"
            size="sm"
            startIcon={<PlusIcon size={14} />}
            disabled={full}
            aria-describedby={full ? 'ae-polls-full' : undefined}
            onClick={() => {
              setComposing(true);
            }}
          >
            {t('New poll', { ns: 'buttons' })}
          </Button>
        )}
      </div>
      {full && (
        <p id="ae-polls-full" className="ae-polls__hint">
          {t('The room holds {{max}} polls at most. Delete one to start another.', { ns: 'labels', vars: { max: limits.perRoom } })}
        </p>
      )}
      {composing && <PollForm onCreated={closeForm} onCancel={closeForm} {...(api === undefined ? {} : { api })} />}
      {ordered.length === 0 ? (
        !composing && <p className="ae-polls__empty">{t('No polls yet. Start one to ask the room.', { ns: 'labels' })}</p>
      ) : (
        <ul className="ae-polls__list">
          {ordered.map((poll) => (
            <li key={poll.id} className="ae-polls__item">
              <PollCard poll={poll} role={role} {...(api === undefined ? {} : { api })} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
