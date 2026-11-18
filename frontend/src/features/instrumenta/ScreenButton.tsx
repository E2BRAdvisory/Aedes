import { useI18n } from '../../i18n/react';
import { IconButton, ScreenShareIcon, ScreenShareOffIcon, Tooltip } from '../../ui';
import { useMediaSupport, useScreenControl } from './controls';

/**
 * Screen share toggle. Hidden where `getDisplayMedia` is missing (the support comes from `services`). Sharing =
 * Verde Ossidiana + "Stop sharing" action label. The click handler starts the capture synchronously.
 */
export function ScreenButton() {
  const { t } = useI18n();
  const support = useMediaSupport();
  const { sharing, busy, toggle } = useScreenControl();
  if (!support.screen) return null;
  const label = sharing ? t('Stop sharing screen', { ns: 'tooltips' }) : t('Share screen', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton
        data-dock-item=""
        data-testid="dock-screen"
        label={label}
        icon={sharing ? <ScreenShareOffIcon size={20} /> : <ScreenShareIcon size={20} />}
        tone={sharing ? 'active' : 'neutral'}
        aria-busy={busy || undefined}
        onClick={toggle}
      />
    </Tooltip>
  );
}
