import { useEffect, useId, useRef, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';

import './Drawer.css';
import { IconButton } from './IconButton';
import { XIcon } from './icons';
import { Portal } from './internal/Portal';
import { cx } from './internal/cx';
import { useFocusTrap, useScrollLock } from './internal/focus';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  /** Visible heading; also the accessible name of the panel. */
  title: ReactNode;
  /** Accessible name of the close button (already translated). */
  closeLabel: string;
  /** Which edge the panel belongs to (logical: `end` is the right edge in LTR, the left in RTL). Default `end`. */
  side?: 'start' | 'end';
  /**
   * Modal (overlay + backdrop + focus trap + `inert` page) for narrow screens; non-modal (default) renders in place
   * as a `complementary` landmark that the layout positions (Tabularium: 340px next to the Spatium grid).
   */
  modal?: boolean;
  /** Non-modal only: keep the panel mounted (hidden) while closed so that its state survives (chat scroll, drafts). */
  keepMounted?: boolean;
  footer?: ReactNode;
  children?: ReactNode;
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  /** `no` keeps in-page translators (browser, Google widget) away from the content: user text, names. */
  translate?: 'yes' | 'no';
}

/** Side panel. Escape closes it when focus is inside; focus moves in on open and returns to the opener on close. */
export function Drawer(props: DrawerProps) {
  const { open, modal = false, keepMounted = false } = props;
  // The Tabularium may start open when a room is entered: that first state must not pull focus away from the page.
  // Focus moves in only on a closed -> open change (written during render: idempotent, so Strict Mode is safe).
  const closedBefore = useRef(!open);
  if (!open) closedBefore.current = true;
  if (modal) {
    return open ? (
      <Portal>
        <ModalDrawer {...props} />
      </Portal>
    ) : null;
  }
  if (!open && !keepMounted) return null;
  return <InlineDrawer {...props} moveFocus={closedBefore.current} />;
}

function Panel({
  panelRef,
  title,
  closeLabel,
  side,
  footer,
  children,
  onClose,
  className,
  translate,
  hidden,
  modal,
}: DrawerProps & { panelRef: RefObject<HTMLDivElement | null>; side: 'start' | 'end'; hidden: boolean; modal: boolean }) {
  const titleId = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.stopPropagation();
      onClose();
    }
  };
  return (
    <div
      ref={panelRef}
      role={modal ? 'dialog' : 'complementary'}
      aria-modal={modal ? true : undefined}
      aria-labelledby={titleId}
      tabIndex={-1}
      hidden={hidden}
      translate={translate}
      className={cx('ae-drawer', `ae-drawer--${side}`, className)}
      onKeyDown={modal ? undefined : onKeyDown}
    >
      <div className="ae-drawer__header">
        <h2 id={titleId} className="ae-drawer__title">
          {title}
        </h2>
        <IconButton label={closeLabel} icon={<XIcon />} size="sm" onClick={onClose} />
      </div>
      <div className="ae-drawer__body">{children}</div>
      {footer !== undefined && <div className="ae-drawer__footer">{footer}</div>}
    </div>
  );
}

function InlineDrawer(props: DrawerProps & { moveFocus: boolean }) {
  const { open, side = 'end', initialFocusRef } = props;
  const ref = useRef<HTMLDivElement>(null);

  const { moveFocus } = props;
  useEffect(() => {
    if (!open || !moveFocus) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialFocusRef?.current ?? ref.current;
    target?.focus();
    return () => {
      if (previous?.isConnected === true) previous.focus();
    };
  }, [open, moveFocus, initialFocusRef]);

  return <Panel {...props} panelRef={ref} side={side} hidden={!open} modal={false} />;
}

function ModalDrawer(props: DrawerProps) {
  const { onClose, side = 'end', initialFocusRef } = props;
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, initialFocusRef, true, onClose);
  useScrollLock(true);
  const onBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };
  return (
    <div className={cx('ae-drawer-backdrop', `ae-drawer-backdrop--${side}`)} onMouseDown={onBackdropMouseDown}>
      <Panel {...props} panelRef={ref} side={side} hidden={false} modal />
    </div>
  );
}
