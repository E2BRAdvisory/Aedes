import { useLayoutEffect, useRef } from 'react';

import type { UseI18n } from '../../i18n/react';
import type { SwatchColor } from './tools/palette';

export interface SwatchProps {
  /** `#rrggbb`, or `transparent` (the "no background" choice). */
  value: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
}

/**
 * One colour of a palette. The colour is the DATA of an annotation (it travels as `#rrggbb`), so it reaches the element as a custom
 * property set through the CSSOM, never as an inline style attribute; the chrome around it is tokens only.
 */
export function Swatch({ value, label, selected, onSelect }: SwatchProps) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    ref.current?.style.setProperty('--ae-swatch', value === 'transparent' ? 'transparent' : value);
  }, [value]);
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      className={value === 'transparent' ? 'ae-annotate__swatch ae-annotate__swatch--none' : 'ae-annotate__swatch'}
      onClick={onSelect}
    />
  );
}

/** The translated name of a palette colour (accessible name of its swatch). */
export function colorName(t: UseI18n['t'], id: SwatchColor['id']): string {
  switch (id) {
    case 'terracotta':
      return t('Terracotta', { ns: 'labels' });
    case 'ocra':
      return t('Ochre', { ns: 'labels' });
    case 'obsidian':
      return t('Obsidian green', { ns: 'labels' });
    case 'azure':
      return t('Azure', { ns: 'labels' });
    case 'travertine':
      return t('Travertine', { ns: 'labels' });
    case 'slate':
      return t('Slate', { ns: 'labels' });
  }
}
