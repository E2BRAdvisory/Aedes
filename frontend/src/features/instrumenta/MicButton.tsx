import { useI18n } from '../../i18n/react';
import { IconButton, MicIcon, MicOffIcon, Tooltip } from '../../ui';
import { useMicControl } from './controls';

/** Microphone toggle. Muted = Terracotta ground + crossed icon + "Unmute" action label (never colour alone; no aria-pressed, see controls.ts). */
export function MicButton() {
  const { t } = useI18n();
  const { on, busy, toggle } = useMicControl();
  const label = on ? t('Mute microphone', { ns: 'tooltips' }) : t('Unmute microphone', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton
        data-dock-item=""
        data-testid="dock-mic"
        label={label}
        icon={on ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
        tone={on ? 'neutral' : 'danger'}
        aria-busy={busy || undefined}
        onClick={toggle}
      />
    </Tooltip>
  );
}
