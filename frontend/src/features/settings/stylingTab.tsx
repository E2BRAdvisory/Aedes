import { useMemo, type ReactNode } from 'react';

import { useButtonFlag } from '../../app/features';
import { useI18n } from '../../i18n/react';
import { RoomBackground } from './RoomBackground';
import { Styling } from './Styling';

/** Same shape as `SettingsTabDef` of `SettingsDialog` (P5-T22): pass it in `extraTabs`. */
export interface StylingTabDef {
  id: string;
  label: string;
  visible?: boolean;
  render: () => ReactNode;
}

/**
 * The "Styling" tab of the settings: the theme and the room background. Hidden when the operator switched both off
 * (`settings.styling`, `settings.room_background`). `<SettingsDialog extraTabs={[useStylingTab()]} />`; memoised, so the dialog does not rebuild its tabs at every render.
 */
export function useStylingTab(): StylingTabDef {
  const { t } = useI18n();
  const styling = useButtonFlag('settings', 'styling');
  const background = useButtonFlag('settings', 'room_background');
  return useMemo(
    () => ({
      id: 'styling',
      label: t('Styling', { ns: 'labels' }),
      visible: styling || background,
      render: () => (
        <div className="st-panel">
          <Styling />
          <RoomBackground />
        </div>
      ),
    }),
    [t, styling, background],
  );
}
