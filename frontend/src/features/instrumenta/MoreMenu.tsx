import type { ReactNode } from 'react';

import { useI18n } from '../../i18n/react';
import type { Features } from '../../core/signaling/protocol.gen';
import { useRoomStore } from '../../store/roomStore';
import { EllipsisIcon, HandIcon, IconButton, Menu, MenuCheckboxItem, MenuItem, MenuSeparator, ScreenShareIcon } from '../../ui';
import { useHandControl, useMediaSupport, useScreenControl, useSwapCameraControl } from './controls';
import { SwapCameraIcon } from './icons';

/** A panel or action of a later phase (whiteboard, polls, breakout, captions, settings, about, ...) hosted by the menu. */
export interface MoreMenuSlot {
  /** Stable id, also the key of the button flags (`buttons[id] === false` hides it). */
  id: string;
  /** Translated label. */
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  /** Server feature (`session.welcome.features`) that must be on; unknown until the welcome arrives, so hidden then. */
  feature?: keyof Features;
  /** Present = a toggle row (`menuitemcheckbox`). */
  pressed?: boolean;
  disabled?: boolean;
  /** Extra visibility rule of the owner (for example "host only"). */
  visible?: boolean;
}

/** Whether a server feature is on: booleans as they are, `{enabled}` objects by their flag. */
export function featureEnabled(features: Features | undefined, key: keyof Features): boolean {
  if (features === undefined) return false;
  const value: unknown = features[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object' && value !== null && 'enabled' in value) return value.enabled === true;
  return value !== undefined && value !== null;
}

/** Slots that survive the button flags, the server features and their own `visible` rule. */
export function visibleSlots(slots: readonly MoreMenuSlot[], flags: Readonly<Record<string, boolean | undefined>>, features: Features | undefined): MoreMenuSlot[] {
  return slots.filter((slot) => flags[slot.id] !== false && slot.visible !== false && (slot.feature === undefined || featureEnabled(features, slot.feature)));
}

/** Controls the dock moved here because the viewport is narrow. */
export interface OverflowControls {
  screen: boolean;
  hand: boolean;
  swap: boolean;
}

function ScreenItem() {
  const { t } = useI18n();
  const support = useMediaSupport();
  const { sharing, busy, toggle } = useScreenControl();
  if (!support.screen) return null;
  return (
    <MenuItem icon={<ScreenShareIcon size={16} />} disabled={busy} onSelect={toggle}>
      {sharing ? t('Stop sharing screen', { ns: 'tooltips' }) : t('Share screen', { ns: 'tooltips' })}
    </MenuItem>
  );
}
function HandItem() {
  const { t } = useI18n();
  const { on, busy, toggle } = useHandControl();
  return (
    <MenuItem icon={<HandIcon size={16} />} disabled={busy} onSelect={toggle}>
      {on ? t('Lower hand', { ns: 'tooltips' }) : t('Raise hand', { ns: 'tooltips' })}
    </MenuItem>
  );
}
function SwapItem() {
  const { t } = useI18n();
  const { available, enabled, busy, swap } = useSwapCameraControl();
  if (!available) return null;
  return (
    <MenuItem icon={<SwapCameraIcon size={16} />} disabled={!enabled || busy} onSelect={swap}>
      {t('Switch camera', { ns: 'tooltips' })}
    </MenuItem>
  );
}

export interface MoreMenuProps {
  slots?: readonly MoreMenuSlot[];
  /** Button flags (config / brand): `false` hides the slot. */
  flags?: Readonly<Record<string, boolean | undefined>>;
  overflow?: OverflowControls;
}

/** True when the menu would have no entry (the dock then does not render its button). */
export function moreMenuIsEmpty(slots: readonly MoreMenuSlot[], flags: Readonly<Record<string, boolean | undefined>>, features: Features | undefined, overflow: OverflowControls): boolean {
  return visibleSlots(slots, flags, features).length === 0 && !overflow.screen && !overflow.hand && !overflow.swap;
}

/** "More" menu of the dock: declarative slots for the Phase 5 panels, plus the controls that did not fit. */
export function MoreMenu({ slots = [], flags = {}, overflow = { screen: false, hand: false, swap: false } }: MoreMenuProps) {
  const { t } = useI18n();
  const features = useRoomStore((s) => s.serverInfo?.features);
  const shown = visibleSlots(slots, flags, features);
  if (moreMenuIsEmpty(slots, flags, features, overflow)) return null;
  const label = t('More', { ns: 'tooltips' });
  const hasOverflow = overflow.screen || overflow.hand || overflow.swap;
  return (
    <Menu
      label={label}
      placement="top"
      align="center"
      trigger={
        <IconButton data-dock-item="" data-testid="dock-more" label={label} icon={<EllipsisIcon size={20} />} />
      }
    >
      {overflow.swap && <SwapItem />}
      {overflow.screen && <ScreenItem />}
      {overflow.hand && <HandItem />}
      {hasOverflow && shown.length > 0 && <MenuSeparator />}
      {shown.map((slot) =>
        slot.pressed === undefined ? (
          <MenuItem key={slot.id} icon={slot.icon} disabled={slot.disabled ?? false} onSelect={slot.onSelect}>
            {slot.label}
          </MenuItem>
        ) : (
          <MenuCheckboxItem key={slot.id} icon={slot.icon} checked={slot.pressed} disabled={slot.disabled ?? false} onCheckedChange={slot.onSelect}>
            {slot.label}
          </MenuCheckboxItem>
        ),
      )}
    </Menu>
  );
}
