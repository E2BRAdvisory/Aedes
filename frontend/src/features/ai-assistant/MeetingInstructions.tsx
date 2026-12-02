import { useId } from 'react';

import { useI18n } from '../../i18n/react';
import { MEETING_INSTRUCTIONS_MAX } from '../../store/aiStore';

export interface MeetingInstructionsProps {
  value: string;
  onChange: (text: string) => void;
  /** `max_meeting_instructions_chars` of the server when known. */
  max?: number;
}

/** Tier-3 preferences ("Answer in Italian, keep it under 120 words"): the server wraps them as untrusted data, they never become a system message. */
export function MeetingInstructions({ value, onChange, max = MEETING_INSTRUCTIONS_MAX }: MeetingInstructionsProps) {
  const { t } = useI18n();
  const id = useId();
  const counterId = useId();
  return (
    <div className="ae-ai__field">
      <label className="ae-ai__label" htmlFor={id}>
        {t('Meeting instructions', { ns: 'labels' })}
      </label>
      <textarea
        id={id}
        className="ae-ai__input"
        rows={3}
        maxLength={max}
        value={value}
        aria-describedby={counterId}
        placeholder={t('For example: answer in Italian, keep it under 120 words', { ns: 'labels' })}
        onChange={(e) => {
          onChange(e.currentTarget.value);
        }}
      />
      <span id={counterId} className="ae-ai__counter">
        {Array.from(value).length}/{max}
      </span>
    </div>
  );
}
