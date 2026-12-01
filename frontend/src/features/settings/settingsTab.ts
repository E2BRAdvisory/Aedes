import { createStore, useStore } from 'zustand';

import { uiStore } from '../../store/uiStore';

/** Name of the panel in `uiStore.panels` that the settings dialog answers to (the More menu and the shortcut open it). */
export const PANEL_SETTINGS_NAME = 'settings';

/** Tab ids of the settings dialog. Features that add a tab (`extraTabs`) pick their own id. */
export const SETTINGS_TABS = ['room', 'recording', 'video', 'audio', 'videoshare', 'profile', 'shortcuts', 'connectivity', 'network', 'layout', 'languages', 'about'] as const;
export type BuiltinSettingsTab = (typeof SETTINGS_TABS)[number];

interface TabState {
  tab: string;
  select(tab: string): void;
}

/** The tab shown by the settings dialog. A tab that is not offered (a guest has no `room` tab) falls back to the first one. */
export const settingsTabStore = createStore<TabState>()((set) => ({
  tab: 'video',
  select: (tab) => {
    set({ tab });
  },
}));

/** Opens the settings dialog, on `tab` when given. */
export function openSettings(tab?: string): void {
  if (tab !== undefined) settingsTabStore.getState().select(tab);
  uiStore.getState().open(PANEL_SETTINGS_NAME);
}

export function useSettingsTab(): [string, (tab: string) => void] {
  const tab = useStore(settingsTabStore, (s) => s.tab);
  return [tab, (next) => { settingsTabStore.getState().select(next); }];
}
