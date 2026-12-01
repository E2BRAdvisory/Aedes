import { memo, useEffect, useId, useRef, useState, type CSSProperties } from 'react';

import { getPolls, type PollOutcome, type PollsApi } from '../../app/services';
import type { PollView, Role } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import './polls.css';
import { canManagePoll, voteShare } from './permissions';

export interface PollCardProps {
  poll: PollView;
  /** Role of the local user: a presenter-level one may close and delete any poll. */
  role: Role | null;
  /** Poll commands; the registered ones (`getPolls()`) by default. Test seam. */
  api?: PollsApi;
}

type Pending = 'vote' | 'close' | 'delete';

/**
 * One poll as the local user sees it (the view the hub builds for each recipient: `isMine`, `myVote`).
 *
 *  - Open: the options are a radio group (arrow keys, Space) that only CHOOSES; "Vote" sends the choice, "Retract my vote" sends -1. Choosing
 *    and sending are separate on purpose: in a browser the arrow keys move the selection of a radio group and fire a change for every step,
 *    which would otherwise be one `poll.vote` per key press. The choice starts at `myVote` and follows it when the room view changes it (the
 *    vote was recorded, or changed from elsewhere); a vote the hub refuses keeps the choice so that it can be sent again.
 *  - Results are always shown (bars, count and share, voters by name unless the poll is anonymous); the leading option of a closed poll is marked.
 *  - Creator or presenter: "Close poll" (open only) and "Delete poll" (asks first, the focus goes to "Cancel").
 *  - A poll deleted while the user was voting is gone from the view and the hub answers `poll.not_found`: the error is a toast even though
 *    the card is gone. Names and texts are rendered as text.
 */
export const PollCard = memo(function PollCard({ poll, role, api }: PollCardProps) {
  const { t, translateError } = useI18n();
  const questionId = useId();
  const groupName = useId();
  const [pending, setPending] = useState<Pending | null>(null);
  const [confirming, setConfirming] = useState(false);
  // the option picked in the group (not yet sent); re-synced when the vote of the room view changes
  const [choice, setChoice] = useState(poll.myVote);
  const [syncedVote, setSyncedVote] = useState(poll.myVote);
  if (syncedVote !== poll.myVote) {
    setSyncedVote(poll.myVote);
    setChoice(poll.myVote);
  }
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // the question takes the focus on "Cancel" (the safe answer); leaving it without deleting returns it to the button that opened it
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) deleteRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const manage = canManagePoll(poll, role);
  const top = Math.max(0, ...poll.options.map((o) => o.votes));
  const creator = poll.isMine ? t('Started by you', { ns: 'labels' }) : t('Started by {{name}}', { ns: 'labels', vars: { name: poll.creatorName } });

  /** Runs a command once at a time: a second click while one is in flight does nothing. */
  const run = (kind: Pending, command: (commands: PollsApi) => Promise<PollOutcome>, done: string): void => {
    if (busy.current) return;
    busy.current = true;
    setPending(kind);
    void command(api ?? getPolls()).then((outcome) => {
      busy.current = false;
      if (outcome.ok) announce(done);
      else toastQueue.push({ kind: 'error', message: translateError(outcome.code) });
      if (!mounted.current) return;
      setPending(null);
      if (kind === 'delete') setConfirming(false);
    });
  };

  const vote = (option: number): void => {
    if (!poll.open) return; // a closed poll is read-only (the group is disabled too)
    run('vote', (c) => c.vote(poll.id, option), option < 0 ? t('Vote removed', { ns: 'toasts' }) : t('Vote recorded', { ns: 'toasts' }));
  };

  return (
    <article className="ae-poll" aria-labelledby={questionId} data-open={poll.open} aria-busy={pending !== null}>
      <header className="ae-poll__header">
        <h3 id={questionId} className="ae-poll__question">
          {poll.question}
        </h3>
        <p className="ae-poll__meta">
          <span className="ae-poll__status" data-open={poll.open}>
            {poll.open ? t('Open', { ns: 'labels' }) : t('Closed', { ns: 'labels' })}
          </span>
          <span>{creator}</span>
          {poll.anonymous && <span>{t('Anonymous', { ns: 'labels' })}</span>}
          <span className="ae-poll__total">{t('{{count}} votes', { ns: 'labels', count: poll.totalVotes })}</span>
        </p>
      </header>

      <fieldset className="ae-poll__options" disabled={!poll.open}>
        <legend className="ae-visually-hidden">{t('Choose an option', { ns: 'labels' })}</legend>
        {poll.options.map((option, index) => {
          const share = voteShare(option.votes, poll.totalVotes);
          const mine = poll.myVote === index;
          // a closed poll shows the vote that counts, not a choice that was never sent
          const picked = poll.open ? choice === index : mine;
          const leading = !poll.open && top > 0 && option.votes === top;
          const voters = option.voters ?? [];
          return (
            <div key={index} className="ae-poll__option" data-mine={mine} data-leading={leading}>
              <label className="ae-poll__choice">
                <input
                  type="radio"
                  name={groupName}
                  className="ae-poll__radio"
                  checked={picked}
                  onChange={() => {
                    setChoice(index); // choosing sends nothing: the "Vote" button does
                  }}
                />
                <span className="ae-poll__text">{option.text}</span>
                {leading && <span className="ae-poll__badge">{t('Most votes', { ns: 'labels' })}</span>}
                <span className="ae-poll__figures">
                  {option.votes} · {share}%
                </span>
              </label>
              <span className="ae-poll__bar" aria-hidden="true">
                <span className="ae-poll__fill" style={{ '--ae-poll-share': `${share}%` } as CSSProperties} />
              </span>
              {voters.length > 0 && <p className="ae-poll__voters">{t('Voted by {{names}}', { ns: 'labels', vars: { names: voters.join(', ') } })}</p>}
            </div>
          );
        })}
      </fieldset>

      <div className="ae-poll__actions">
        {poll.open && (
          <Button
            size="sm"
            variant="primary"
            loading={pending === 'vote'}
            disabled={choice < 0 || choice === poll.myVote}
            onClick={() => {
              vote(choice);
            }}
          >
            {t('Vote', { ns: 'buttons' })}
          </Button>
        )}
        {poll.open && poll.myVote >= 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              vote(-1);
            }}
          >
            {t('Retract my vote', { ns: 'buttons' })}
          </Button>
        )}
        {manage && !confirming && (
          <>
            {poll.open && (
              <Button
                size="sm"
                variant="secondary"
                loading={pending === 'close'}
                onClick={() => {
                  run('close', (c) => c.close(poll.id), t('Poll closed', { ns: 'toasts' }));
                }}
              >
                {t('Close poll', { ns: 'buttons' })}
              </Button>
            )}
            <Button
              ref={deleteRef}
              size="sm"
              variant="ghost"
              onClick={() => {
                setConfirming(true);
              }}
            >
              {t('Delete poll', { ns: 'buttons' })}
            </Button>
          </>
        )}
      </div>

      {manage && confirming && (
        <div className="ae-poll__confirm" role="group" aria-label={t('Delete this poll for everyone?', { ns: 'labels' })}>
          <span className="ae-poll__confirm-text">{t('Delete this poll for everyone?', { ns: 'labels' })}</span>
          <Button
            ref={cancelRef}
            size="sm"
            variant="ghost"
            onClick={() => {
              setConfirming(false);
            }}
          >
            {t('Cancel', { ns: 'buttons' })}
          </Button>
          <Button
            size="sm"
            variant="danger"
            loading={pending === 'delete'}
            onClick={() => {
              run('delete', (c) => c.remove(poll.id), t('Poll deleted', { ns: 'toasts' }));
            }}
          >
            {t('Delete poll', { ns: 'buttons' })}
          </Button>
        </div>
      )}
    </article>
  );
});
