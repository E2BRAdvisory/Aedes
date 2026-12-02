import { useSyncExternalStore } from 'react';

import { getBrand, subscribeBrand } from '../../app/brand';
import { useI18n } from '../../i18n/react';
import { IconButton } from '../../ui/IconButton';
import { LayoutGridIcon } from '../../ui/icons';
import { Menu, MenuItem } from '../../ui/Menu';

/**
 * Limen: the app switcher, a menu of the other apps of the deployment (`brand.app_switcher`, validated by `parseAppSwitcher`). It renders nothing
 * when the operator listed none. Each entry opens in a new tab with `noopener,noreferrer`: leaving the room page would drop the call.
 * Labels are text; the URL is not shown or kept anywhere else.
 */
export function AppSwitcher() {
  const { t } = useI18n();
  const brand = useSyncExternalStore(subscribeBrand, getBrand, getBrand);
  if (brand.appSwitcher.length === 0) return null;
  const label = t('Other apps', { ns: 'tooltips' });
  return (
    <Menu label={label} trigger={<IconButton data-testid="limen-app-switcher" label={label} title={label} icon={<LayoutGridIcon size={16} />} size="sm" />}>
      {brand.appSwitcher.map((app) => (
        <MenuItem
          key={app.url}
          onSelect={() => {
            window.open(app.url, '_blank', 'noopener,noreferrer');
          }}
        >
          {app.label}
        </MenuItem>
      ))}
    </Menu>
  );
}
