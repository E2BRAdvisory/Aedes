import { useMemo, type ReactNode } from 'react';

import { controlEnabled, useButtonFlags } from '../../app/features';
import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { Dialog, Tab, TabList, TabPanel, Tabs } from '../../ui';
import { Connectivity } from './Connectivity';
import { NetworkPanel } from '../network/NetworkPanel';
import { canModerate } from '../moderation/permissions';
import { AboutSettings } from './About';
import { AudioSettings } from './Audio';
import { LanguageSettings } from './Languages';
import { LayoutSettings } from './Layout';
import { ProfileSettings } from './Profile';
import { RecordingSettings } from './Recording';
import { RoomSettings } from './Room';
import { Shortcuts } from './Shortcuts';
import { VideoSettings } from './Video';
import { VideoShare } from './VideoShare';
import './settings.css';
import { useSettingsTab } from './settingsTab';

/** A tab that a feature adds to the dialog (the Styling tab of the themes, for one). */
export interface SettingsTabDef {
  /** Stable id; it becomes part of DOM ids. */
  id: string;
  /** Translated label. */
  label: string;
  /** False hides the tab (a guest, a server feature that is off). Default true. */
  visible?: boolean;
  render: () => ReactNode;
}

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  /** Tabs of other features, shown after "Layout" and before "Languages". */
  extraTabs?: readonly SettingsTabDef[];
}

/**
 * The settings of the room as a modal with tabs (WAI-ARIA tabs: arrows, Home and End move between them; only the selected panel is
 * mounted, so the network sampler and the connectivity test run only while their tab is open). Tabs for the host and presenters
 * (Room) and for server features that are off (Recording, Shared video) are not offered. The dialog closes with Escape, the close
 * button or the backdrop, and focus goes back to the control that opened it.
 */
export function SettingsDialog({ open, onClose, extraTabs = [] }: SettingsDialogProps) {
  const { t } = useI18n();
  const role = useRoomStore((s) => s.role);
  const features = useRoomStore((s) => s.serverInfo?.features);
  const [selected, select] = useSettingsTab();
  const buttonFlags = useButtonFlags(); // the operator's `buttons.settings.*` (W15 integration: a tab that is off is not offered)

  const tabs = useMemo<SettingsTabDef[]>(() => {
    const all: SettingsTabDef[] = [
      { id: 'room', label: t('Room', { ns: 'labels' }), visible: canModerate(role), render: () => <RoomSettings /> },
      { id: 'recording', label: t('Recording', { ns: 'labels' }), visible: features?.recording === true, render: () => <RecordingSettings /> },
      { id: 'video', label: t('Video', { ns: 'labels' }), render: () => <VideoSettings /> },
      { id: 'audio', label: t('Audio', { ns: 'labels' }), render: () => <AudioSettings /> },
      { id: 'videoshare', label: t('Shared video', { ns: 'labels' }), visible: features?.player !== false, render: () => <div className="st-panel"><VideoShare /></div> },
      { id: 'profile', label: t('Profile', { ns: 'labels' }), render: () => <ProfileSettings /> },
      { id: 'shortcuts', label: t('Shortcuts', { ns: 'labels' }), render: () => <div className="st-panel"><Shortcuts /></div> },
      { id: 'connectivity', label: t('Connectivity', { ns: 'labels' }), render: () => <div className="st-panel"><Connectivity /></div> },
      { id: 'network', label: t('Network', { ns: 'labels' }), render: () => <div className="st-panel"><NetworkPanel open /></div> },
      { id: 'layout', label: t('Layout', { ns: 'labels' }), render: () => <LayoutSettings /> },
      // P5-T24: the Styling tab arrives here through `extraTabs`
      ...extraTabs,
      { id: 'languages', label: t('Languages', { ns: 'labels' }), render: () => <LanguageSettings /> },
      { id: 'about', label: t('About', { ns: 'labels' }), render: () => <AboutSettings /> },
    ];
    return all.filter((tab) => tab.visible !== false && controlEnabled(buttonFlags, `settingsTab.${tab.id}`));
  }, [t, role, features, extraTabs, buttonFlags]);

  const first = tabs[0]?.id ?? '';
  const current = tabs.some((tab) => tab.id === selected) ? selected : first;

  return (
    <Dialog open={open} onClose={onClose} title={t('Settings', { ns: 'dialogs' })} closeLabel={t('Close', { ns: 'buttons' })} size="lg" className="st-dialog">
      <Tabs value={current} onValueChange={select}>
        <TabList label={t('Settings sections', { ns: 'labels' })} className="st-tabs__list">
          {tabs.map((tab) => (
            <Tab key={tab.id} value={tab.id}>
              {tab.label}
            </Tab>
          ))}
        </TabList>
        {tabs.map((tab) => (
          <TabPanel key={tab.id} value={tab.id}>
            {tab.id === current ? tab.render() : null}
          </TabPanel>
        ))}
      </Tabs>
    </Dialog>
  );
}
