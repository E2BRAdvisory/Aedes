import { useStore } from 'zustand';

import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { Dialog } from '../../ui/Dialog';
import './breakout.css';
import { PANEL_BREAKOUT } from './constants';
import { BreakoutManager } from './Manager';

export { PANEL_BREAKOUT };

/**
 * The manager's dialog (More menu > Breakout rooms): modal, focus trapped, Escape closes. The entry that opens it is visible to
 * managers only; the content is mounted only while the dialog is open, so a half-typed setup or message does not outlive it.
 */
export function BreakoutPanel() {
  const { t } = useI18n();
  const open = useStore(uiStore, (s) => s.panels.includes(PANEL_BREAKOUT));
  return (
    <Dialog
      open={open}
      onClose={() => {
        uiStore.getState().close(PANEL_BREAKOUT);
      }}
      title={t('Breakout rooms', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      size="lg"
    >
      <BreakoutManager />
    </Dialog>
  );
}
