import { useI18n } from '../../i18n/react';
import {
  settingsStore,
  useSettingsStore,
  type AspectRatio,
  type BarPosition,
  type ParticipantView,
  type PinPosition,
  type ScreenCameraLayout,
  type SettingKey,
  type Settings,
} from '../../store/settingsStore';
import { Select, Switch } from '../../ui';
import { SettingsRow, SettingsSection } from './fields';

interface Choice<V extends string> {
  value: V;
  label: string;
}

/** One `<select>` bound to one persisted setting; a value the store refuses leaves the setting as it was. */
function ChoiceRow<K extends SettingKey>({ name, label, options, hint }: { name: K; label: string; options: readonly Choice<Settings[K] & string>[]; hint?: string }) {
  const value = useSettingsStore((s) => s[name]) as Settings[K] & string;
  return (
    <SettingsRow label={label} {...(hint === undefined ? {} : { hint })}>
      <Select
        label={label}
        value={value}
        options={options}
        onValueChange={(next) => {
          settingsStore.getState().set(name, next as Settings[K]);
        }}
      />
    </SettingsRow>
  );
}

/**
 * Settings tab "Layout": how the participants are arranged (grid, speaker, sidebar), the shape of the tiles, where the pinned
 * tile and the dock go, how a screen share and a camera share the stage, and whether the dock hides itself.
 */
export function LayoutSettings() {
  const { t } = useI18n();
  const keep = useSettingsStore((s) => s.keepButtonsVisible);
  const views: Choice<ParticipantView>[] = [
    { value: 'auto', label: t('Automatic', { ns: 'labels' }) },
    { value: 'grid', label: t('Grid', { ns: 'labels' }) },
    { value: 'speaker', label: t('Speaker in focus', { ns: 'labels' }) },
    { value: 'sidebar', label: t('Sidebar', { ns: 'labels' }) },
  ];
  const aspects: Choice<AspectRatio>[] = [
    { value: '16:9', label: t('Widescreen (16:9)', { ns: 'labels' }) },
    { value: '4:3', label: t('Standard (4:3)', { ns: 'labels' }) },
    { value: '1:1', label: t('Square (1:1)', { ns: 'labels' }) },
    { value: '9:16', label: t('Portrait (9:16)', { ns: 'labels' }) },
  ];
  const sides: Choice<PinPosition>[] = [
    { value: 'left', label: t('Left', { ns: 'labels' }) },
    { value: 'right', label: t('Right', { ns: 'labels' }) },
    { value: 'top', label: t('Top', { ns: 'labels' }) },
    { value: 'bottom', label: t('Bottom', { ns: 'labels' }) },
  ];
  const bars: Choice<BarPosition>[] = [
    { value: 'bottom', label: t('Bottom', { ns: 'labels' }) },
    { value: 'top', label: t('Top', { ns: 'labels' }) },
  ];
  const screens: Choice<ScreenCameraLayout>[] = [
    { value: 'overlay', label: t('Camera over the screen', { ns: 'labels' }) },
    { value: 'side', label: t('Side by side', { ns: 'labels' }) },
    { value: 'stack', label: t('Stacked', { ns: 'labels' }) },
  ];
  return (
    <div className="st-panel">
      <SettingsSection id="layout-grid" title={t('Participants', { ns: 'labels' })}>
        <ChoiceRow name="participantView" label={t('Participant view', { ns: 'labels' })} options={views} />
        <ChoiceRow name="aspectRatio" label={t('Tile shape', { ns: 'labels' })} options={aspects} />
        <ChoiceRow name="pinPosition" label={t('Pinned tile strip', { ns: 'labels' })} hint={t('Where the other participants go while one tile is pinned.', { ns: 'labels' })} options={sides} />
        <ChoiceRow name="screenCameraLayout" label={t('Screen and camera', { ns: 'labels' })} options={screens} />
      </SettingsSection>
      <SettingsSection id="layout-dock" title={t('Controls', { ns: 'labels' })}>
        <ChoiceRow name="barPosition" label={t('Dock position', { ns: 'labels' })} options={bars} />
        <SettingsRow label={t('Keep the buttons visible', { ns: 'labels' })} hint={t('Otherwise the dock hides itself after a few seconds without movement.', { ns: 'labels' })}>
          <Switch
            aria-label={t('Keep the buttons visible', { ns: 'labels' })}
            checked={keep}
            onCheckedChange={(on) => {
              settingsStore.getState().set('keepButtonsVisible', on);
            }}
          />
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}
