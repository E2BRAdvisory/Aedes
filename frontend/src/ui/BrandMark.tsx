import type { CSSProperties } from 'react';

import './BrandMark.css';
import { cx } from './internal/cx';

export interface BrandMarkProps {
  /** Edge in px. Default: the `--ae-mark-size` of the context, else 1.5rem. */
  size?: number;
  className?: string;
}

/**
 * The Aedes symbol (Context/Brand.md section 1): the Vermilion roof, the gable "A" with its counter-form, the two pillars, and
 * the axis and crossbar with their peer nodes and the white central node. Decorative: the name comes from the text next to it, so it
 * is `aria-hidden`. The colours are the brand tokens of tokens.css and follow the theme (dark: light A and pillars, teal lines;
 * light: teal A, charcoal right pillar, Vermilion lines). Plain shapes, no mask, clip path or gradient, so several marks (or a
 * hidden one) never depend on each other. The geometry is the one generated into public/images/brand/aedes-symbol.svg
 * (a test keeps them equal; do not edit the numbers by hand).
 */
export function BrandMark({ size, className }: BrandMarkProps) {
  const style = size === undefined ? undefined : ({ '--ae-mark-size': `${String(size)}px` } as CSSProperties);
  return (
    <svg className={cx('ae-mark', className)} style={style} viewBox="0 0 128 128" aria-hidden="true" focusable="false">
      <path className="ae-mark__roof" d="M10 54L64 14L118 54" strokeWidth="11" strokeLinejoin="miter" strokeMiterlimit="10" />
      <rect className="ae-mark__pillar-l" x="20" y="58" width="11" height="56" rx="1.5" />
      <rect className="ae-mark__pillar-r" x="97" y="58" width="11" height="56" rx="1.5" />
      <path className="ae-mark__a" fillRule="evenodd" d="M64 24L94 114H77L71 96H57L51 114H34ZM64 58L68.5 82H59.5Z" />
      <path className="ae-mark__lines" d="M64 32V100M42 82H86" strokeWidth="3.2" strokeLinecap="round" />
      <circle className="ae-mark__node" cx="64" cy="46" r="3.6" />
      <circle className="ae-mark__node" cx="42" cy="82" r="4.2" />
      <circle className="ae-mark__node" cx="86" cy="82" r="4.2" />
      <circle className="ae-mark__centre" cx="64" cy="82" r="5.2" strokeWidth="2.4" />
    </svg>
  );
}
