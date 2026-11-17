import { useId, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react';

import './Switch.css';
import { cx } from './internal/cx';

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'aria-checked' | 'onChange' | 'children' | 'type'> {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Visible label (already translated); clicking it toggles the switch. Without it, pass `aria-label`. */
  label?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

/** On/off setting: `role="switch"` button with `aria-checked`; Space and Enter toggle. */
export function Switch({ checked, onCheckedChange, label, id, className, onClick, ...rest }: SwitchProps) {
  const generated = useId();
  const controlId = id ?? generated;
  return (
    <span className={cx('ae-switch', className)}>
      <button
        {...rest}
        id={controlId}
        type="button"
        role="switch"
        aria-checked={checked}
        className="ae-switch__control"
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) onCheckedChange(!checked);
        }}
      >
        <span className="ae-switch__thumb" aria-hidden="true" />
      </button>
      {label !== undefined && (
        <label htmlFor={controlId} className="ae-switch__label">
          {label}
        </label>
      )}
    </span>
  );
}
