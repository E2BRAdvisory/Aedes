import { useEffect } from 'react';
import { useStore } from 'zustand';

import type { PollsApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { Dialog } from '../../ui/Dialog';
import { PANEL_POLLS } from './panel';
import { PollsPanel } from './PollsPanel';

export interface PollsDialogProps {
  api?: PollsApi;
}

/**
 * The polls panel as a modal of the room (opened by the More menu entry or by the "View polls" action of a new-poll toast): focus trap,
 * Escape and the close button close it, the focus returns to the dock. Mounted once in the room page; renders nothing while the server has
 * polls off. Leaving the room closes it, so the next room does not open with it.
 */
export function PollsDialog({ api }: PollsDialogProps) {
  const { t } = useI18n();
  const open = useStore(uiStore, (s) => s.panels.includes(PANEL_POLLS));
  const enabled = useRoomStore((s) => s.serverInfo?.features.polls === true);
  useEffect(
    () => () => {
      uiStore.getState().close(PANEL_POLLS);
    },
    [],
  );
  if (!open || !enabled) return null;
  return (
    <Dialog
      open
      size="lg"
      title={t('Polls', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={() => {
        uiStore.getState().close(PANEL_POLLS);
      }}
    >
      <PollsPanel {...(api === undefined ? {} : { api })} />
    </Dialog>
  );
}
