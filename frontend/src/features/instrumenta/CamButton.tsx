import { useI18n } from '../../i18n/react';
import { IconButton, Tooltip, VideoIcon, VideoOffIcon } from '../../ui';
import { SwapCameraIcon } from './icons';
import { useCamControl, useSwapCameraControl } from './controls';

/** Camera toggle: off = Terracotta ground + crossed icon + "Turn on" action label. */
export function CamButton() {
  const { t } = useI18n();
  const { on, busy, toggle } = useCamControl();
  const label = on ? t('Turn off camera', { ns: 'tooltips' }) : t('Turn on camera', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton
        data-dock-item=""
        data-testid="dock-cam"
        label={label}
        icon={on ? <VideoIcon size={20} /> : <VideoOffIcon size={20} />}
        tone={on ? 'neutral' : 'danger'}
        aria-busy={busy || undefined}
        onClick={toggle}
      />
    </Tooltip>
  );
}

/** Front/back camera swap: only with two or more cameras, never while recording, disabled while the camera is off. */
export function SwapCameraButton() {
  const { t } = useI18n();
  const { available, enabled, busy, swap } = useSwapCameraControl();
  if (!available) return null;
  const label = t('Switch camera', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton data-dock-item="" data-testid="dock-swap" label={label} icon={<SwapCameraIcon size={20} />} disabled={!enabled || busy} aria-busy={busy || undefined} onClick={swap} />
    </Tooltip>
  );
}
