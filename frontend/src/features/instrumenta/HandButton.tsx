import { useI18n } from '../../i18n/react';
import { HandIcon, IconButton, Tooltip } from '../../ui';
import { useHandControl } from './controls';

/** Raise / lower hand (`peer.status{hand}`); the state is read back from the peers store. */
export function HandButton() {
  const { t } = useI18n();
  const { on, busy, toggle } = useHandControl();
  const label = on ? t('Lower hand', { ns: 'tooltips' }) : t('Raise hand', { ns: 'tooltips' });
  return (
    <Tooltip content={label} asLabel>
      <IconButton data-dock-item="" data-testid="dock-hand" label={label} icon={<HandIcon size={20} />} aria-busy={busy || undefined} onClick={toggle} />
    </Tooltip>
  );
}
