import type { Ref, SelectHTMLAttributes } from 'react';

import './Select.css';
import { ChevronDownIcon } from './icons';
import { cx } from './internal/cx';

export interface SelectOption {
  value: string;
  /** Visible text (already translated, or a device label). */
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange' | 'children' | 'defaultValue' | 'aria-label' | 'aria-labelledby'> {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  /** Accessible name (already translated). Pass this or `labelledBy`. */
  label?: string;
  labelledBy?: string;
  /** Shown while `value` is `''` and no option has that value; not selectable afterwards. */
  placeholder?: string;
  ref?: Ref<HTMLSelectElement>;
}

/**
 * Single choice from a list: a styled native `<select>` (role combobox/listbox, native keyboard, native pickers on
 * mobile). Chosen on purpose over a custom listbox for device pickers, where the platform behaviour is the better one.
 */
export function Select({ value, onValueChange, options, label, labelledBy, placeholder, className, ...rest }: SelectProps) {
  const showPlaceholder = placeholder !== undefined && !options.some((option) => option.value === value);
  return (
    <span className={cx('ae-select', className)}>
      <select
        {...rest}
        value={value}
        aria-label={label}
        aria-labelledby={labelledBy}
        className="ae-select__control"
        onChange={(event) => {
          onValueChange(event.currentTarget.value);
        }}
      >
        {showPlaceholder && (
          <option value={value} disabled hidden>
            {placeholder}
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDownIcon className="ae-select__chevron" size={16} />
    </span>
  );
}
