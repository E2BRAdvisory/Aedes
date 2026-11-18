import { useI18n } from '../../i18n/react';
import { IconButton, MicIcon, MicOffIcon, Tooltip } from '../../ui';
import { useMediaStore } from '../../store/mediaStore';
import { useMicControl } from './controls';
import { usePushToTalkButton } from './PushToTalk';

/** Microphone toggle. Muted = Terracotta ground + crossed icon + "Unmute" action label (never colour alone; no aria-pressed, see controls.ts). */
export function MicButton() {
  const { t } = useI18n();
  const { on, busy, toggle, ptt: gate } = useMicControl();
  const ptt = usePushToTalkButton();
  const pttHeld = useMediaStore((s) => s.ptt.pressed);
  const pttReady = t('Push-to-talk ready: hold space to talk', { ns: 'tooltips' });
  const pttLive = t('Push-to-talk: you are talking', { ns: 'tooltips' });
  const label = on ? t('Mute microphone', { ns: 'tooltips' }) : t('Unmute microphone', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton
        data-dock-item=""
        data-testid="dock-mic"
        label={label}
        icon={on ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
        tone={!on ? 'danger' : gate === 'live' ? 'active' : 'neutral'}
        aria-description={gate === 'ready' ? pttReady : gate === 'live' ? pttLive : undefined}
        aria-busy={busy || undefined}
        data-ptt={pttHeld ? 'held' : gate === 'ready' ? 'ready' : undefined}
        onPointerDown={ptt.onPointerDown}
        onContextMenu={ptt.onContextMenu}
        onClick={() => {
          if (!ptt.consumeClick()) toggle();
        }}
      />
    </Tooltip>
  );
}
