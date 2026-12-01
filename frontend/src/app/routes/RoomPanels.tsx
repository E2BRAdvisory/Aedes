import { useMemo } from 'react';
import { useStore } from 'zustand';

import { SettingsDialog } from '../../features/settings'; // P5-T22
import { useStylingTab } from '../../features/settings/stylingTab'; // P5-T24
import { NetworkPanel } from '../../features/network/NetworkPanel';
import { RecordingControls } from '../../features/recording';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { Dialog } from '../../ui/Dialog';

/** Names of the panels that live in `uiStore.panels` (the MoreMenu and the shortcuts open them, the dialogs below close them). */
export const PANEL_SETTINGS = 'settings';
export const PANEL_NETWORK = 'network';
export const PANEL_RECORDING = 'recording';

const close = (panel: string) => (): void => {
  uiStore.getState().close(panel);
};

/**
 * Dialogs of the room that host the panels of the features: the settings (tabs, P5-T22), the network
 * panel and the recording controls. They are modal (focus trap, Escape closes, focus returns to the dock). Mount once.
 */
export function RoomPanels() {
  const { t } = useI18n();
  const panels = useStore(uiStore, (s) => s.panels);
  const closeLabel = t('Close', { ns: 'buttons' });
  const stylingTab = useStylingTab(); // P5-T24
  const extraTabs = useMemo(() => [stylingTab], [stylingTab]); // P5-T24
  return (
    <>
      {/* P5-T22: the settings are tabs; P5-T24 passes its Styling tab (themes and the room background) as `extraTabs` */}
      <SettingsDialog open={panels.includes(PANEL_SETTINGS)} onClose={close(PANEL_SETTINGS)} extraTabs={extraTabs} />
      <Dialog open={panels.includes(PANEL_NETWORK)} onClose={close(PANEL_NETWORK)} title={t('Network', { ns: 'dialogs' })} closeLabel={closeLabel} size="lg">
        <NetworkPanel open />
      </Dialog>
      <Dialog open={panels.includes(PANEL_RECORDING)} onClose={close(PANEL_RECORDING)} title={t('Recording', { ns: 'dialogs' })} closeLabel={closeLabel} size="sm">
        <RecordingControls />
      </Dialog>
    </>
  );
}
