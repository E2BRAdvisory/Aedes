import type { CSSProperties } from 'react';

import './Spinner.css';
import { cx } from './internal/cx';

export interface SpinnerProps {
  /**
   * Accessible name ("Loading..."), supplied by the caller (already translated). With it the spinner is a
   * `role="status"` live region; without it the spinner is decorative (`aria-hidden`), for use next to a text label.
   */
  label?: string;
  /** Edge in px. Default: `1em` (scales with the font size of the context). */
  size?: number;
  className?: string;
}

/** Indeterminate progress ring. Takes the colour of the surrounding text (`currentColor`). */
export function Spinner({ label, size, className }: SpinnerProps) {
  const style = size === undefined ? undefined : ({ '--ae-spinner-size': `${size}px` } as CSSProperties);
  return label === undefined ? (
    <span className={cx('ae-spinner', className)} style={style} aria-hidden="true" />
  ) : (
    <span className={cx('ae-spinner', className)} style={style} role="status" aria-label={label} />
  );
}
