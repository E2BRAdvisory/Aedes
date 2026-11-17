import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';

import './Button.css';
import type { ButtonSize, ButtonVariant } from './Button';
import { cx } from './internal/cx';

/** Semantic tone of a control: `danger` = muted / camera off / leave (Terracotta), `active` = on (Verde Ossidiana). */
export type IconButtonTone = 'neutral' | 'danger' | 'active';

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label' | 'aria-pressed'> {
  /** Accessible name (already translated). Mandatory: an icon has no text. Wrap in `Tooltip` to show it on hover. */
  label: string;
  icon: ReactNode;
  /** Default `ghost`. */
  variant?: ButtonVariant;
  size?: ButtonSize;
  tone?: IconButtonTone;
  /** Toggle state (`aria-pressed`); leave undefined for a plain action. */
  pressed?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

/** Square icon-only button; `label` becomes `aria-label`. */
export function IconButton({ label, icon, variant = 'ghost', size = 'md', tone = 'neutral', pressed, type = 'button', className, ...rest }: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      className={cx('ae-button', 'ae-button--icon', `ae-button--${variant}`, size !== 'md' && `ae-button--${size}`, tone !== 'neutral' && `ae-button--tone-${tone}`, className)}
    >
      {icon}
    </button>
  );
}
