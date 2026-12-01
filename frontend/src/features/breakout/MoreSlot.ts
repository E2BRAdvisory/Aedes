import { createElement, useMemo } from 'react';

import type { MoreMenuSlot } from '../instrumenta';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { UsersIcon } from '../../ui/icons';
import { PANEL_BREAKOUT } from './constants';
import { useIsBreakoutManager } from './useBreakout';

/**
 * The More menu entry that opens the manager. Shown to managers only (presenter level; the hub's own `isManager` once it has sent a
 * state) and only when the server has breakout rooms on (`feature: 'breakout'`: the menu hides it until the welcome says so).
 */
export function useBreakoutMoreSlot(): MoreMenuSlot {
  const { t } = useI18n();
  const manager = useIsBreakoutManager();
  return useMemo(
    () => ({
      id: 'breakout',
      feature: 'breakout',
      label: t('Breakout rooms', { ns: 'buttons' }),
      icon: createElement(UsersIcon, { size: 16 }),
      visible: manager,
      onSelect: () => {
        uiStore.getState().open(PANEL_BREAKOUT);
      },
    }),
    [t, manager],
  );
}
