import { useId, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';

import './Dialog.css';
import { IconButton } from './IconButton';
import { XIcon } from './icons';
import { Portal } from './internal/Portal';
import { cx } from './internal/cx';
import { useFocusTrap, useScrollLock } from './internal/focus';

export interface DialogProps {
  open: boolean;
  /** Called on Escape, backdrop click and the close button. The caller owns `open`. */
  onClose: () => void;
  /** Visible heading; also the accessible name (`aria-labelledby`). */
  title: ReactNode;
  description?: ReactNode;
  /** Accessible name of the close button (already translated). Required: the primitive has no text of its own. */
  closeLabel: string;
  /** Actions row (buttons) under the body. */
  footer?: ReactNode;
  children?: ReactNode;
  /** `alertdialog` for confirmations that need an answer. Default `dialog`. */
  role?: 'dialog' | 'alertdialog';
  /** When false, Escape and the backdrop do not close the dialog and there is no close button (the footer decides). Default true. */
  dismissible?: boolean;
  size?: 'sm' | 'md' | 'lg';
  /** Element to focus on open (e.g. the cancel button of a destructive confirmation). Default: first tabbable. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
}

/**
 * Modal dialog: `aria-modal`, focus trap (Tab wraps), Escape closes, focus returns to the opener, the rest of the
 * page is `inert` and does not scroll. Rendered in a portal, only while `open`.
 */
export function Dialog(props: DialogProps) {
  return props.open ? (
    <Portal>
      <DialogContent {...props} />
    </Portal>
  ) : null;
}

function DialogContent({ onClose, title, description, closeLabel, footer, children, role = 'dialog', dismissible = true, size = 'md', initialFocusRef, className }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useFocusTrap(ref, true, initialFocusRef, true, dismissible ? onClose : undefined);
  useScrollLock(true);

  const onBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (dismissible && event.target === event.currentTarget) onClose();
  };

  return (
    // The backdrop only reacts to the pointer: keyboard users have Escape and the close button.
    <div className="ae-dialog-backdrop" onMouseDown={onBackdropMouseDown}>
      <div
        ref={ref}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description === undefined ? undefined : descriptionId}
        tabIndex={-1}
        className={cx('ae-dialog', size !== 'md' && `ae-dialog--${size}`, className)}
      >
        <div className="ae-dialog__header">
          <h2 id={titleId} className="ae-dialog__title">
            {title}
          </h2>
          {dismissible && <IconButton label={closeLabel} icon={<XIcon />} size="sm" onClick={onClose} />}
        </div>
        {description !== undefined && (
          <p id={descriptionId} className="ae-dialog__description">
            {description}
          </p>
        )}
        <div className="ae-dialog__body">{children}</div>
        {footer !== undefined && <div className="ae-dialog__footer">{footer}</div>}
      </div>
    </div>
  );
}
