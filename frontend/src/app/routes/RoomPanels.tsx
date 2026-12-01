import { useStore } from 'zustand';

import { Connectivity } from '../../features/settings/Connectivity';
import { Shortcuts } from '../../features/settings/Shortcuts';
import { VideoEffects } from '../../features/settings/VideoEffects';
import { VideoShare } from '../../features/settings/VideoShare'; // P5-T09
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
 * Dialogs of the room that host the panels of the features: settings (video effects, connectivity test, shortcuts), the network
 * panel and the recording controls. They are modal (focus trap, Escape closes, focus returns to the dock). Mount once.
 */
export function RoomPanels() {
  const { t } = useI18n();
  const panels = useStore(uiStore, (s) => s.panels);
  const closeLabel = t('Close', { ns: 'buttons' });
  return (
    <>
      <Dialog open={panels.includes(PANEL_SETTINGS)} onClose={close(PANEL_SETTINGS)} title={t('Settings', { ns: 'dialogs' })} closeLabel={closeLabel} size="lg">
        <section aria-label={t('Video effects', { ns: 'labels' })}>
          <VideoEffects />
        </section>
        {/* P5-T09: VideoShare is its own labelled section */}
        <VideoShare />
        <section aria-label={t('Connectivity', { ns: 'labels' })}>
          <Connectivity />
        </section>
        <section aria-label={t('Keyboard shortcuts', { ns: 'labels' })}>
          <Shortcuts />
        </section>
      </Dialog>
      <Dialog open={panels.includes(PANEL_NETWORK)} onClose={close(PANEL_NETWORK)} title={t('Network', { ns: 'dialogs' })} closeLabel={closeLabel} size="lg">
        <NetworkPanel open />
      </Dialog>
      <Dialog open={panels.includes(PANEL_RECORDING)} onClose={close(PANEL_RECORDING)} title={t('Recording', { ns: 'dialogs' })} closeLabel={closeLabel} size="sm">
        <RecordingControls />
      </Dialog>
    </>
  );
}
