// Settings dialog with its tabs (P5-T22). Features add a tab with `extraTabs`; anything can open the dialog with `openSettings(tab?)`.
export { SettingsDialog, type SettingsDialogProps, type SettingsTabDef } from './SettingsDialog';
export { openSettings, settingsTabStore, SETTINGS_TABS, type BuiltinSettingsTab } from './settingsTab';
