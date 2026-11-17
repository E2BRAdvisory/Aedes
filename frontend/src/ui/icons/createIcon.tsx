import { createElement, type ReactElement, type Ref, type SVGProps } from 'react';

import './icons.css';

export type IconShape = 'path' | 'circle' | 'rect' | 'line' | 'polyline' | 'polygon' | 'ellipse';
export type IconNode = readonly [shape: IconShape, attributes: Readonly<Record<string, string>>];

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children' | 'width' | 'height' | 'viewBox' | 'ref'> {
  /** Edge in px (the glyph is a 24-unit viewBox scaled to it). Default 20. */
  size?: number;
  /** Accessible name. Without it the icon is decorative (`aria-hidden`); with it the SVG gets `role="img"`. */
  label?: string;
  ref?: Ref<SVGSVGElement>;
}

export interface IconOptions {
  /** Directional glyph that must be flipped when the document is right-to-left (`dir="rtl"`). */
  mirrorInRtl?: boolean;
}

export interface IconComponent {
  (props: IconProps): ReactElement;
  displayName?: string | undefined;
}

/**
 * Builds an icon component. Strokes and fills are `currentColor` only: the colour comes from the CSS `color` of
 * the context, so semantic tinting (Verde Ossidiana / Ocra / Terracotta) is the caller's CSS, not the glyph's.
 */
export function createIcon(name: string, nodes: readonly IconNode[], options: IconOptions = {}): IconComponent {
  const Icon: IconComponent = ({ size = 20, label, className, ...rest }) => {
    const classes = ['ae-icon', options.mirrorInRtl === true ? 'ae-icon--rtl-mirror' : '', className ?? ''].filter(Boolean).join(' ');
    const a11y = label === undefined ? ({ 'aria-hidden': true } as const) : ({ role: 'img', 'aria-label': label } as const);
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        focusable="false"
        {...a11y}
        {...rest}
        className={classes}
      >
        {nodes.map(([shape, attributes], index) => createElement(shape, { key: index, ...attributes }))}
      </svg>
    );
  };
  Icon.displayName = `${name}Icon`;
  return Icon;
}
