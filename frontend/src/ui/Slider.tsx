import type { CSSProperties, InputHTMLAttributes, Ref } from 'react';

import './Slider.css';
import { cx } from './internal/cx';

export interface SliderProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'min' | 'max' | 'step' | 'defaultValue' | 'aria-label' | 'aria-labelledby' | 'aria-valuetext'> {
  value: number;
  onValueChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Accessible name (already translated). Pass this or `labelledBy`. */
  label?: string;
  /** Id of the element that names the slider. */
  labelledBy?: string;
  /** Human text for assistive technology when the number alone is unclear ("40 percent", "Medium"). */
  valueText?: (value: number) => string;
  ref?: Ref<HTMLInputElement>;
}

/**
 * Range input: a native `<input type="range">` (role slider, arrow/Page/Home/End keys, touch) styled with the
 * tokens. The filled part of the track follows the value.
 */
export function Slider({ value, onValueChange, min = 0, max = 100, step = 1, label, labelledBy, valueText, className, style, ...rest }: SliderProps) {
  const span = max - min;
  const percent = span > 0 ? Math.min(100, Math.max(0, ((value - min) / span) * 100)) : 0;
  return (
    <input
      {...rest}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-valuetext={valueText?.(value)}
      className={cx('ae-slider', className)}
      style={{ ...style, '--ae-slider-fill': `${percent}%` } as CSSProperties}
      onChange={(event) => {
        onValueChange(Number(event.currentTarget.value));
      }}
    />
  );
}
