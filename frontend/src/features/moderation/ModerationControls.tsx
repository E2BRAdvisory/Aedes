import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { Menu, MenuItem, MenuSeparator } from '../../ui';
import { ChevronDownIcon, ShieldCheckIcon } from '../../ui/icons';
import { JoinLock } from './JoinLock';
import './moderation.css';
import { roomWide } from './actions';
import { openModerationDialog } from './dialogState';
import { canModerate } from './permissions';

/**
 * Room-level moderation menu (mute, hide, stop sharing for everyone; room lock; join lock; remove everyone; leave for
 * everyone). Renders nothing for a guest and disappears (menu included) the moment the role drops below presenter.
 */
export function ModerationControls() {
  const tools = useI18n();
  const { t } = tools;
  const role = useRoomStore((s) => s.role);
  const locked = useRoomStore((s) => s.locked);
  if (!canModerate(role)) return null;
  return (
    <Menu
      label={t('Moderation', { ns: 'labels' })}
     
      trigger={
        <Button variant="secondary" size="sm" startIcon={<ShieldCheckIcon />} endIcon={<ChevronDownIcon />}>
          {t('Moderation', { ns: 'buttons' })}
        </Button>
      }
    >
      <MenuItem
        onSelect={() => {
          void roomWide('muteAll', tools);
        }}
      >
        {t('Mute everyone', { ns: 'buttons' })}
      </MenuItem>
      <MenuItem
        onSelect={() => {
          void roomWide('hideAll', tools);
        }}
      >
        {t('Turn off every camera', { ns: 'buttons' })}
      </MenuItem>
      <MenuItem
        onSelect={() => {
          void roomWide('stopScreenAll', tools);
        }}
      >
        {t('Stop every screen share', { ns: 'buttons' })}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        onSelect={() => {
          openModerationDialog({ kind: 'roomLock' });
        }}
      >
        {locked ? t('Room lock…', { ns: 'buttons' }) : t('Lock room…', { ns: 'buttons' })}
      </MenuItem>
      <JoinLock />
      <MenuSeparator />
      <MenuItem
        tone="danger"
        onSelect={() => {
          openModerationDialog({ kind: 'ejectAll' });
        }}
      >
        {t('Remove everyone…', { ns: 'buttons' })}
      </MenuItem>
      <MenuItem
        tone="danger"
        onSelect={() => {
          openModerationDialog({ kind: 'leaveForAll' });
        }}
      >
        {t('Leave for everyone…', { ns: 'buttons' })}
      </MenuItem>
    </Menu>
  );
}
