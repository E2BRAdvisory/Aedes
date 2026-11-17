import { memo } from 'react';

import { useI18n } from '../../i18n/react';
import { EllipsisIcon, IconButton, Menu, MenuItem, MenuSeparator } from '../../ui';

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
      {items.map((item) => (
        <MenuItemWithSeparator key={item.id} item={item} />
      ))}
    </Menu>
  );
});

function MenuItemWithSeparator({ item }: { item: TileMenuItem }) {
  return (
    <>
      {item.separatorBefore === true && <MenuSeparator />}
      <MenuItem onSelect={item.onSelect} tone={item.tone ?? 'default'} disabled={item.disabled === true}>
        {item.label}
      </MenuItem>
    </>
  );
}
