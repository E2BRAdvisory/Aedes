import type { ButtonHTMLAttributes, MouseEvent, ReactNode, Ref } from 'react';

import './Button.css';
import { Spinner } from './Spinner';
import { cx } from './internal/cx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Default `secondary`. `primary` = main action (Verde Ossidiana), `danger` = destructive (Terracotta). */
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Busy: `aria-busy`, spinner, clicks ignored; the button stays focusable (no `disabled`). */
  loading?: boolean;
  startIcon?: ReactNode;
  endIcon?: ReactNode;
  fullWidth?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

/** Text button. `type` defaults to `button` (never submits a form by accident). Visible text arrives as children. */
export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  startIcon,
  endIcon,
  fullWidth = false,
  type = 'button',
  className,
  disabled,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled}
      aria-busy={loading ? true : undefined}
      aria-disabled={loading ? true : undefined}
      className={cx('ae-button', `ae-button--${variant}`, size !== 'md' && `ae-button--${size}`, fullWidth && 'ae-button--full', loading && 'ae-button--loading', className)}
      onClick={handleClick}
    >
      {loading ? <Spinner /> : startIcon !== undefined && <span className="ae-button__icon">{startIcon}</span>}
      <span className="ae-button__label">{children}</span>
      {endIcon !== undefined && <span className="ae-button__icon">{endIcon}</span>}
    </button>
  );
}
