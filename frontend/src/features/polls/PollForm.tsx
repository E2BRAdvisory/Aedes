import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';

import { analyzePollDraft, getPolls, type PollsApi } from '../../app/services';
import { PollOptionMaxLen, PollQuestionMaxLen } from '../../core/signaling/protocol.gen';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Switch';
import { IconButton, PlusIcon, TrashIcon } from '../../ui';
import { toastQueue } from '../../ui/toastQueue';
import './polls.css';
import { usePollLimits } from './usePollLimits';

export interface PollFormProps {
  /** Called once the hub accepted the poll (`pollId` is `null` if the ack carried none). */
  onCreated?: (pollId: string | null) => void;
  onCancel?: () => void;
  /** Poll commands; the registered ones (`getPolls()`) by default. Test seam. */
  api?: PollsApi;
}

interface Entry {
  id: number;
  value: string;
}

/** Options a new poll starts with (the minimum the hub accepts). */
const START_OPTIONS = 2;

/**
 * Form of a new poll: question, 2 to `limits.pollMaxOptions` options, "anonymous".
 *
 * The draft is cleaned by the SAME rules as the hub (`analyzePollDraft`): an entry that repeats an earlier one (case-insensitive) is flagged
 * while the user types and counts once; fewer than two distinct options, an empty question and a text the rules refuse are shown inline on the
 * submit and the request is not sent. Whatever the hub refuses with (limit reached by another client, not allowed) is shown inline and as a
 * toast with the text of the error. The question gets the focus when the form opens.
 */
export function PollForm({ onCreated, onCancel, api }: PollFormProps) {
  const { t, translateError } = useI18n();
  const limits = usePollLimits();
  const ids = useRef(0);
  const nextEntry = (): Entry => ({ id: ids.current++, value: '' });
  const [question, setQuestion] = useState('');
  const [entries, setEntries] = useState<Entry[]>(() => Array.from({ length: START_OPTIONS }, nextEntry));
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const questionRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef(new Map<number, HTMLInputElement>());
  const focusEntry = useRef<number | null>(null);
  const mounted = useRef(true);
  const baseId = useId();
  const questionId = `${baseId}-q`;
  const questionErrorId = `${baseId}-qe`;
  const formErrorId = `${baseId}-fe`;

  useEffect(() => {
    mounted.current = true;
    questionRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  // a field added by "Add option" takes the focus once it exists
  useEffect(() => {
    if (focusEntry.current === null) return;
    optionRefs.current.get(focusEntry.current)?.focus();
    focusEntry.current = null;
  }, [entries]);

  const analysis = useMemo(
    () =>
      analyzePollDraft(
        question,
        entries.map((e) => e.value),
        limits,
      ),
    [question, entries, limits],
  );

  const updateEntry = (id: number, value: string): void => {
    setEntries((list) => list.map((e) => (e.id === id ? { ...e, value } : e)));
    setFailure(null);
  };
  const addEntry = (): void => {
    if (entries.length >= limits.options) return;
    const entry = nextEntry();
    focusEntry.current = entry.id;
    setEntries((list) => [...list, entry]);
  };
  const removeEntry = (id: number, index: number): void => {
    if (entries.length <= START_OPTIONS) return;
    // the focus goes to the neighbour that takes the place of the removed field
    const neighbour = entries[index + 1] ?? entries[index - 1];
    focusEntry.current = neighbour?.id ?? null;
    setEntries((list) => list.filter((e) => e.id !== id));
    optionRefs.current.delete(id);
  };

  const questionError =
    analysis.questionIssue === 'required' ? translateError('poll.question_required') : analysis.questionIssue === 'invalid' ? t('This text cannot be used.', { ns: 'labels' }) : null;
  const optionsError =
    analysis.code === 'poll.invalid_options'
      ? t('Add at least {{min}} different options.', { ns: 'labels', vars: { min: 2 } })
      : null;
  const formError = failure ?? (attempted ? optionsError : null);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (busy) return;
    setAttempted(true);
    setFailure(null);
    if (analysis.code !== null) {
      // the hub would refuse it: say where, do not send
      if (analysis.questionIssue !== null) {
        questionRef.current?.focus();
      } else {
        const bad = analysis.options.findIndex((o) => o.issue === 'invalid');
        const target = entries[bad >= 0 ? bad : entries.findIndex((_, i) => analysis.options[i]?.issue === 'empty' || analysis.options[i]?.issue === 'duplicate')];
        if (target !== undefined) optionRefs.current.get(target.id)?.focus();
      }
      return;
    }
    setBusy(true);
    void (api ?? getPolls())
      .create({ question, options: entries.map((e) => e.value), anonymous })
      .then((outcome) => {
        if (outcome.ok) {
          toastQueue.push({ kind: 'success', message: t('Poll created', { ns: 'toasts' }) });
          if (mounted.current) onCreated?.(outcome.pollId);
          return;
        }
        const message = translateError(outcome.code);
        toastQueue.push({ kind: 'error', message });
        if (!mounted.current) return;
        setBusy(false);
        setFailure(message);
      });
  };

  return (
    <form className="ae-poll-form" onSubmit={submit} noValidate aria-label={t('New poll', { ns: 'labels' })}>
      <div className="ae-poll-form__field">
        <label htmlFor={questionId} className="ae-poll-form__label">
          {t('Question', { ns: 'labels' })}
        </label>
        <input
          ref={questionRef}
          id={questionId}
          type="text"
          className="ae-poll-form__input"
          value={question}
          maxLength={PollQuestionMaxLen}
          autoComplete="off"
          aria-invalid={attempted && questionError !== null}
          aria-describedby={attempted && questionError !== null ? questionErrorId : undefined}
          onChange={(e) => {
            setQuestion(e.currentTarget.value);
            setFailure(null);
          }}
        />
        {attempted && questionError !== null && (
          <span id={questionErrorId} role="alert" className="ae-poll-form__error">
            {questionError}
          </span>
        )}
      </div>

      <fieldset className="ae-poll-form__options">
        <legend className="ae-poll-form__label">{t('Options', { ns: 'labels' })}</legend>
        {entries.map((entry, index) => {
          const state = analysis.options[index];
          const hintId = `${baseId}-o${entry.id}`;
          const hint =
            state?.issue === 'duplicate'
              ? t('Same as option {{n}}: it counts once.', { ns: 'labels', vars: { n: (state.duplicateOf ?? 0) + 1 } })
              : state?.issue === 'invalid'
                ? t('This text cannot be used.', { ns: 'labels' })
                : null;
          const invalid = state?.issue === 'invalid' || state?.issue === 'duplicate';
          return (
            <div key={entry.id} className="ae-poll-form__option">
              <div className="ae-poll-form__option-row">
                <input
                  ref={(el) => {
                    if (el === null) optionRefs.current.delete(entry.id);
                    else optionRefs.current.set(entry.id, el);
                  }}
                  type="text"
                  className="ae-poll-form__input"
                  value={entry.value}
                  maxLength={PollOptionMaxLen}
                  autoComplete="off"
                  aria-label={t('Option {{n}}', { ns: 'labels', vars: { n: index + 1 } })}
                  aria-invalid={invalid}
                  aria-describedby={hint === null ? undefined : hintId}
                  onChange={(e) => {
                    updateEntry(entry.id, e.currentTarget.value);
                  }}
                />
                {entries.length > START_OPTIONS && (
                  <IconButton
                    size="sm"
                    icon={<TrashIcon size={14} />}
                    label={t('Remove option {{n}}', { ns: 'buttons', vars: { n: index + 1 } })}
                    onClick={() => {
                      removeEntry(entry.id, index);
                    }}
                  />
                )}
              </div>
              {hint !== null && (
                <span id={hintId} className="ae-poll-form__hint" data-kind={state?.issue}>
                  {hint}
                </span>
              )}
            </div>
          );
        })}
        <div className="ae-poll-form__add">
          <Button size="sm" variant="ghost" startIcon={<PlusIcon size={14} />} disabled={entries.length >= limits.options} onClick={addEntry}>
            {t('Add option', { ns: 'buttons' })}
          </Button>
          {entries.length >= limits.options && <span className="ae-poll-form__hint">{t('Up to {{max}} options.', { ns: 'labels', vars: { max: limits.options } })}</span>}
        </div>
      </fieldset>

      <Switch
        checked={anonymous}
        onCheckedChange={setAnonymous}
        label={t('Anonymous: voters are not shown', { ns: 'labels' })}
      />

      {formError !== null && (
        <span id={formErrorId} role="alert" className="ae-poll-form__error">
          {formError}
        </span>
      )}

      <div className="ae-poll-form__actions">
        {onCancel !== undefined && (
          <Button variant="ghost" onClick={onCancel}>
            {t('Cancel', { ns: 'buttons' })}
          </Button>
        )}
        <Button type="submit" variant="primary" loading={busy}>
          {t('Create poll', { ns: 'buttons' })}
        </Button>
      </div>
    </form>
  );
}
