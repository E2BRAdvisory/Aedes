import { useShallow } from 'zustand/react/shallow';

import { useI18n } from '../../i18n/react';
import { usePeersStore } from '../../store/peersStore';
import { useRecordingStore } from '../../store/recordingStore';
import { RecordIcon } from '../../ui/icons';
import './recording.css';

/**
 * Tells everybody that the meeting is being recorded: a persistent strip, never dismissible. It shows when the room
 * carries a recording notice (`moderation.recording_notice`, set by a presenter-level recorder, with its optional text) or
 * when any other participant reports `peer.status{rec}` (a guest's recording has no room-wide notice). The local user's
 * own recording is the Limen badge. Names and the notice text come from other participants: rendered as text only.
 *
 * The strip sits inside a polite live region that is always mounted (an empty block has no height), so it is announced when it appears and when its wording changes.
 */
export function RecordingNotice() {
  const { t } = useI18n();
  const notice = useRecordingStore((s) => s.notice);
  const recorders = usePeersStore(useShallow((s) => [...s.peers.values()].filter((p) => p.status.rec).map((p) => p.name)));
  let text = '';
  if (notice !== null) text = notice.text ?? t('This meeting is being recorded', { ns: 'labels' });
  else if (recorders.length === 1) text = t('{{name}} is recording this meeting', { ns: 'labels', vars: { name: recorders[0] ?? '' } });
  else if (recorders.length > 1) text = t('{{count}} participants are recording this meeting', { ns: 'labels', count: recorders.length });
  return (
    <div role="status">
      {text === '' ? null : (
        <div className="ae-recnotice">
          <RecordIcon className="ae-recnotice__icon" size={14} />
          <span className="ae-recnotice__text">{text}</span>
        </div>
      )}
    </div>
  );
}
