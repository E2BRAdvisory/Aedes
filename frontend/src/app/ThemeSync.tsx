import { useEffect } from 'react';

import { startThemeSync } from './themes';

/** Applies the theme of the user (and of the server) to the page; renders nothing. Mount once, at the root. */
export function ThemeSync(): null {
  useEffect(() => startThemeSync(), []);
  return null;
}
