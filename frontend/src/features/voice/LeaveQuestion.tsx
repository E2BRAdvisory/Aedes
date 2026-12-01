import { useRef } from 'react';

import { getVoice } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import './voice.css';

/**
 * "Leave the room?" after the user said so. The question is open for ten seconds (the controller closes it), takes "yes" and "no" by
 * voice, and has the same two answers as buttons; the focus starts on Cancel, so a stray Enter never leaves. Escape, the close button
 * and the backdrop all answer "no".
 */
export function VoiceLeaveQuestion() {
  const pending = useCollabStore((s) => s.voice.leavePending);
  return pending ? <QuestionContent /> : null;
}

function QuestionContent() {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const no = (): void => {
    getVoice().cancelLeave();
  };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={t('Leave the room?', { ns: 'dialogs' })}
      description={t('You asked to leave by voice. Say yes or no, or use the buttons.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      initialFocusRef={cancelRef}
      onClose={no}
      footer={
        <div className="ae-voice-dialog__footer">
          <Button ref={cancelRef} variant="secondary" onClick={no}>
            {t('Stay', { ns: 'buttons' })}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              getVoice().confirmLeave();
            }}
          >
            {t('Leave', { ns: 'buttons' })}
          </Button>
        </div>
      }
    />
  );
}
