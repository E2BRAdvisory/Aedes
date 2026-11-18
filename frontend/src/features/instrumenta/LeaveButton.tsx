import { useRef, useState } from 'react';

import { services } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Button, Dialog, IconButton, Menu, MenuItem, PhoneOffIcon, Tooltip } from '../../ui';

export interface LeaveButtonProps {
  /** Runs after the room has been left (the room page navigates away). */
  onLeft?: () => void;
  /** Ask before leaving. Default false: the spec asks for confirmation only for "end for everyone". */
  confirm?: boolean;
  /** Host action ("leave for all", `moderation.eject_all`, wired by the moderation feature). Present = the button opens a menu. */
  onLeaveForAll?: () => Promise<void> | void;
}

/** Leave (Terracotta, exit). With `onLeaveForAll` it opens a menu with "Leave" and a confirmed "End for everyone". */
export function LeaveButton({ onLeft, confirm = false, onLeaveForAll }: LeaveButtonProps) {
  const { t } = useI18n();
  const [asking, setAsking] = useState<'leave' | 'all' | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const label = t('Leave room', { ns: 'tooltips' });

  const leave = (): void => {
    setAsking(null);
    services.room.leave();
    onLeft?.();
  };
  const leaveForAll = (): void => {
    setAsking(null);
    void Promise.resolve()
      .then(() => onLeaveForAll?.())
      .catch(() => undefined)
      .then(leave);
  };
  const button = <IconButton data-dock-item="" data-testid="dock-leave" variant="danger" label={label} icon={<PhoneOffIcon size={20} />} onClick={onLeaveForAll === undefined ? () => { if (confirm) setAsking('leave'); else leave(); } : undefined} />;

  return (
    <>
      {onLeaveForAll === undefined ? (
        <Tooltip content={label} asLabel>
          {button}
        </Tooltip>
      ) : (
        <Menu label={label} placement="top" align="center" trigger={button}>
          <MenuItem tone="danger" icon={<PhoneOffIcon size={16} />} onSelect={confirm ? () => { setAsking('leave'); } : leave}>
            {t('Leave', { ns: 'buttons' })}
          </MenuItem>
          <MenuItem tone="danger" onSelect={() => { setAsking('all'); }}>
            {t('End for everyone', { ns: 'buttons' })}
          </MenuItem>
        </Menu>
      )}
      <Dialog
        open={asking !== null}
        onClose={() => { setAsking(null); }}
        role="alertdialog"
        size="sm"
        closeLabel={t('Close', { ns: 'buttons' })}
        title={asking === 'all' ? t('End the call for everyone?', { ns: 'dialogs' }) : t('Leave the room?', { ns: 'dialogs' })}
        description={asking === 'all' ? t('Every participant will be removed from the room.', { ns: 'dialogs' }) : t('You can join again with the same link.', { ns: 'dialogs' })}
        initialFocusRef={cancelRef}
        footer={
          <>
            <Button ref={cancelRef} variant="ghost" onClick={() => { setAsking(null); }}>
              {t('Cancel', { ns: 'buttons' })}
            </Button>
            <Button variant="danger" onClick={asking === 'all' ? leaveForAll : leave}>
              {asking === 'all' ? t('End for everyone', { ns: 'buttons' }) : t('Leave', { ns: 'buttons' })}
            </Button>
          </>
        }
      />
    </>
  );
}
