import { useEffect, useReducer } from 'react';

import { formatRecordingTime, getRecording } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { RecordIcon } from '../../ui/icons';
import './RecordingBadge.css';

/**
 * Limen: the local recording, with its clock. Hidden when not recording. The state comes from `mediaStore.recording`
 * (bound from `media.recording`); the time is read from the recording facade on a 1 s tick that only runs while the
 * recording is running (paused and saving show the frozen value, with no timer).
 *
 * Terracotta marks the dot (a recording is an attention state, never the relay Ocra); the state is also written out
 * ("Recording", "Paused", "Saving…"), and a separate, always-mounted live region carries only that word, so it speaks on a change (including the first appearance) and not every second.
 */
export function RecordingBadge() {
  const { t } = useI18n();
  const state = useMediaStore((s) => s.recording.state);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (state !== 'recording') return undefined;
    const id = setInterval(tick, 1000);
    return () => {
      clearInterval(id);
    };
  }, [state]);
  const idle = state === 'idle';
  const label = state === 'recording' ? t('Recording', { ns: 'labels' }) : state === 'paused' ? t('Recording paused', { ns: 'labels' }) : t('Saving the recording', { ns: 'labels' });
  return (
    <>
      {/* Always mounted, empty while idle: text inserted into an existing live region is announced, a region born with its text may not be. */}
      <span className="ae-visually-hidden" role="status">
        {idle ? '' : label}
      </span>
      {idle ? null : (
        <span className="ae-rec" data-state={state}>
          <RecordIcon className="ae-rec__dot" size={14} />
          <span className="ae-rec__label" aria-hidden="true">
            {label}
          </span>
          <span className="ae-rec__time" role="timer" aria-label={t('Recording time', { ns: 'labels' })}>
            {formatRecordingTime(getRecording().elapsedMs())}
          </span>
        </span>
      )}
    </>
  );
}
