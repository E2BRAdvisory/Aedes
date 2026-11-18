import { memo } from 'react';

import { useI18n } from '../../i18n/react';
import { EllipsisIcon, IconButton, Menu, MenuCheckboxItem, MenuItem, MenuRadioItem, MenuSeparator, Slider } from '../../ui';

/**
 * One entry of a tile's menu. Spatium builds the built-in entries (pin); other features hand theirs in through
 * `Grid`'s `tileMenuItems` (moderation: P4-T17, per-tile actions: P5-T21). `label` is already translated.
 */
export interface TileMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  /** Draws a separator above the entry. */
  separatorBefore?: boolean;
  /**
   * How the entry behaves; omitted = `action` (a plain command, the only kind moderation uses). `checkbox` and `radio`
   * are stateful (`checked`, exposed as `menuitemcheckbox` / `menuitemradio`); `slider` is a labelled range (`slider`).
   */
  kind?: 'action' | 'checkbox' | 'radio' | 'slider';
  checked?: boolean;
  /** Radio entries with the same `group`, next to each other, form one named group (`groupLabel`, already translated). */
  group?: string;
  groupLabel?: string;
  /** Action only: the menu stays open after the command (zoom in / out). */
  keepOpen?: boolean;
  slider?: TileMenuSlider;
}

export interface TileMenuSlider {
  value: number;
  min: number;
  max: number;
  step?: number;
  onValueChange: (value: number) => void;
  /** Text for assistive technology and for the visible readout ("80%"). */
  valueText: (value: number) => string;
}

export interface TileMenuProps {
  /** Name of the participant the menu belongs to (for the accessible name of the trigger). */
  participant: string;
  items: readonly TileMenuItem[];
}

/** Shell of the per-tile menu: a trigger button plus the `Menu` primitive over `items`. Renders nothing without items. */
export const TileMenu = memo(function TileMenu({ participant, items }: TileMenuProps) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <Menu
      label={t('Actions for {{name}}', { ns: 'labels', vars: { name: participant } })}
      placement="bottom"
      trigger={
        <IconButton
          className="sp-tile__menu-button"
          size="sm"
          label={t('Actions for {{name}}', { ns: 'labels', vars: { name: participant } })}
          icon={<EllipsisIcon />}
        />
      }
    >
      {groupItems(items).map((entry) =>
        entry.kind === 'group' ? (
          <div key={entry.key} role="group" aria-label={entry.label} className="sp-menu-group">
            {entry.items.map((item) => (
              <MenuItemWithSeparator key={item.id} item={item} />
            ))}
          </div>
        ) : (
          <MenuItemWithSeparator key={entry.item.id} item={entry.item} />
        ),
      )}
    </Menu>
  );
});

type Entry = { kind: 'single'; item: TileMenuItem } | { kind: 'group'; key: string; label: string; items: TileMenuItem[] };

/** Consecutive radio entries sharing a `group` become one `role="group"`; everything else stays flat. */
function groupItems(items: readonly TileMenuItem[]): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (item.kind === 'radio' && item.group !== undefined) {
      if (last?.kind === 'group' && last.key === item.group && item.separatorBefore !== true) last.items.push(item);
      else out.push({ kind: 'group', key: item.group, label: item.groupLabel ?? item.group, items: [item] });
    } else out.push({ kind: 'single', item });
  }
  return out;
}

function MenuItemWithSeparator({ item }: { item: TileMenuItem }) {
  return (
    <>
      {item.separatorBefore === true && <MenuSeparator />}
      <TileMenuEntry item={item} />
    </>
  );
}

function TileMenuEntry({ item }: { item: TileMenuItem }) {
  const disabled = item.disabled === true;
  switch (item.kind) {
    case 'checkbox':
      return (
        <MenuCheckboxItem checked={item.checked === true} onCheckedChange={item.onSelect} disabled={disabled}>
          {item.label}
        </MenuCheckboxItem>
      );
    case 'radio':
      return (
        <MenuRadioItem checked={item.checked === true} onSelect={item.onSelect} disabled={disabled}>
          {item.label}
        </MenuRadioItem>
      );
    case 'slider': {
      const slider = item.slider;
      if (slider === undefined) return null;
      return (
        <div role="group" aria-label={item.label} className="sp-menu-slider">
          <span className="sp-menu-slider__label" aria-hidden="true">
            {item.label}
          </span>
          <Slider
            label={item.label}
            value={slider.value}
            min={slider.min}
            max={slider.max}
            step={slider.step ?? 1}
            valueText={slider.valueText}
            disabled={disabled}
            onValueChange={slider.onValueChange}
          />
          <span className="sp-menu-slider__value" aria-hidden="true">
            {slider.valueText(slider.value)}
          </span>
        </div>
      );
    }
    default:
      return (
        <MenuItem onSelect={item.onSelect} tone={item.tone ?? 'default'} disabled={disabled} closeOnSelect={item.keepOpen !== true}>
          {item.label}
        </MenuItem>
      );
  }
}
