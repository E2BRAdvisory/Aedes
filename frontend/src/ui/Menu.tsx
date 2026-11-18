import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';

import './Menu.css';
import { CheckIcon } from './icons';
import { Portal } from './internal/Portal';
import { cx } from './internal/cx';
import { mergeRefs } from './internal/mergeRefs';
import type { Align, Placement } from './internal/position';
import { useFloating } from './internal/useFloating';

interface MenuContextValue {
  close: (restoreFocus: boolean) => void;
}
const MenuContext = createContext<MenuContextValue | null>(null);

/** The props `Menu` reads from and adds to its trigger. */
interface TriggerProps {
  ref?: Ref<HTMLElement>;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface MenuProps {
  /** The button that opens the menu (one element; it gets `aria-haspopup`, `aria-expanded`, `aria-controls`). */
  trigger: ReactElement<TriggerProps>;
  /** Accessible name of the menu (already translated). */
  label: string;
  /** `MenuItem`, `MenuCheckboxItem`, `MenuRadioItem`, `MenuSeparator`. */
  children: ReactNode;
  /** Controlled state. Omit it for an uncontrolled menu. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Default `bottom` (logical sides flip in RTL; the menu flips when it does not fit). */
  placement?: Placement;
  /** Default `start`: the menu edge lines up with the trigger edge. */
  align?: Align;
}

type FocusTarget = 'first' | 'last';
const ITEM_SELECTOR =
  '[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"]), input[type="range"]:not(:disabled)';

/**
 * Dropdown menu (WAI-ARIA menu button pattern): Enter, Space or ArrowDown open it on the first item, ArrowUp on the
 * last; inside, arrows move (wrapping), Home/End jump, a typed letter jumps to the next item starting with it, Escape
 * closes and returns focus to the trigger, Tab closes, a pointer press outside closes. Selecting an item runs its
 * `onSelect` and closes the menu (checkbox items stay open).
 */
export function Menu({ trigger, label, children, open, defaultOpen = false, onOpenChange, placement = 'bottom', align = 'start' }: MenuProps) {
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const isOpen = open ?? innerOpen;
  const menuId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const [focusTarget, setFocusTarget] = useState<FocusTarget>('first');

  const controlled = open !== undefined;
  // Latest props for callbacks that must keep their identity across renders (`close` is a dependency of effects).
  const latest = useRef({ isOpen, onOpenChange });
  useEffect(() => {
    latest.current = { isOpen, onOpenChange };
  });

  const setOpen = (next: boolean) => {
    if (!controlled) setInnerOpen(next);
    if (next !== isOpen) onOpenChange?.(next);
  };
  const close = useCallback(
    (restoreFocus: boolean) => {
      if (!controlled) setInnerOpen(false);
      if (latest.current.isOpen) latest.current.onOpenChange?.(false);
      if (restoreFocus) triggerRef.current?.focus();
    },
    [controlled],
  );
  const menuContext = useMemo(() => ({ close }), [close]);

  const props = trigger.props;
  const triggerProps: TriggerProps & Record<string, unknown> = {
    ref: mergeRefs<HTMLElement>(triggerRef, props.ref),
    'aria-haspopup': 'menu',
    'aria-expanded': isOpen,
    'aria-controls': isOpen ? menuId : undefined,
    onClick: (event) => {
      props.onClick?.(event);
      if (event.defaultPrevented) return;
      setFocusTarget('first');
      setOpen(!isOpen);
    },
    onKeyDown: (event) => {
      props.onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setFocusTarget(event.key === 'ArrowDown' ? 'first' : 'last');
        setOpen(true);
      }
    },
  };

  return (
    <MenuContext.Provider value={menuContext}>
      {cloneElement(trigger, triggerProps)}
      {isOpen && (
        <Portal>
          <MenuList id={menuId} label={label} anchor={triggerRef} placement={placement} align={align} focusTarget={focusTarget} onClose={close}>
            {children}
          </MenuList>
        </Portal>
      )}
    </MenuContext.Provider>
  );
}

function MenuList({
  id,
  label,
  anchor,
  placement,
  align,
  focusTarget,
  onClose,
  children,
}: {
  id: string;
  label: string;
  anchor: { current: HTMLElement | null };
  placement: Placement;
  align: Align;
  focusTarget: FocusTarget;
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: '', timer: null as ReturnType<typeof setTimeout> | null });
  const { style, ready } = useFloating({ open: true, anchorRef: anchor, floatingRef: ref, placement, align, offset: 4 });

  const items = (): HTMLElement[] => Array.from(ref.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);

  // Focus moves in only once the menu has been measured and shown: browsers ignore focus() on `visibility: hidden`.
  useEffect(() => {
    if (!ready) return;
    const all = items();
    const target = focusTarget === 'last' ? all[all.length - 1] : all[0];
    (target ?? ref.current)?.focus();
  }, [ready, focusTarget]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (ref.current?.contains(target) === true || anchor.current?.contains(target) === true) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, onClose]);

  // The typed-letters buffer lives and dies with the menu: its timer is cleared on unmount only, never by a re-render.
  useEffect(() => {
    const state = typeahead.current;
    return () => {
      if (state.timer !== null) clearTimeout(state.timer);
      state.timer = null;
      state.text = '';
    };
  }, []);

  const move = (delta: number | 'first' | 'last') => {
    const all = items();
    if (all.length === 0) return;
    const current = all.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (delta === 'first') next = 0;
    else if (delta === 'last') next = all.length - 1;
    else next = current < 0 ? (delta > 0 ? 0 : all.length - 1) : (current + delta + all.length) % all.length;
    all[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        move(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        move(-1);
        return;
      case 'Home':
        event.preventDefault();
        move('first');
        return;
      case 'End':
        event.preventDefault();
        move('last');
        return;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
        return;
      case 'Tab':
        onClose(true);
        return;
      default:
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== ' ') {
      const state = typeahead.current;
      if (state.timer !== null) clearTimeout(state.timer);
      state.text += event.key.toLowerCase();
      state.timer = setTimeout(() => {
        state.text = '';
      }, 500);
      const all = items();
      const start = Math.max(0, all.indexOf(document.activeElement as HTMLElement) + (state.text.length === 1 ? 1 : 0));
      const ordered = [...all.slice(start), ...all.slice(0, start)];
      ordered.find((item) => item.textContent.trim().toLowerCase().startsWith(state.text))?.focus();
    }
  };

  return (
    <div ref={ref} id={id} role="menu" aria-label={label} aria-orientation="vertical" tabIndex={-1} className="ae-menu" style={style} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}

interface ItemBaseProps {
  disabled?: boolean;
  icon?: ReactNode;
  /** Keyboard shortcut hint, mono font (text, e.g. "M"). */
  shortcut?: string;
  children: ReactNode;
}

export interface MenuItemProps extends ItemBaseProps {
  onSelect?: () => void;
  /** `danger` = destructive or leaving (Terracotta). */
  tone?: 'default' | 'danger';
  /** Default true. */
  closeOnSelect?: boolean;
}

function useMenu(): MenuContextValue {
  const context = useContext(MenuContext);
  if (context === null) throw new Error('MenuItem must be rendered inside <Menu>');
  return context;
}

export function MenuItem({ onSelect, disabled = false, tone = 'default', closeOnSelect = true, icon, shortcut, children }: MenuItemProps) {
  const { close } = useMenu();
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={disabled ? true : undefined}
      className={cx('ae-menu__item', tone === 'danger' && 'ae-menu__item--danger')}
      onPointerMove={(event) => {
        if (!disabled && document.activeElement !== event.currentTarget) event.currentTarget.focus();
      }}
      onClick={() => {
        if (disabled) return;
        onSelect?.();
        if (closeOnSelect) close(true);
      }}
    >
      {icon !== undefined && <span className="ae-menu__icon">{icon}</span>}
      <span className="ae-menu__label">{children}</span>
      {shortcut !== undefined && <span className="ae-menu__shortcut">{shortcut}</span>}
    </button>
  );
}

export interface MenuCheckboxItemProps extends ItemBaseProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Default false: toggles are usually flipped in a row. */
  closeOnSelect?: boolean;
}

export function MenuCheckboxItem({ checked, onCheckedChange, disabled = false, closeOnSelect = false, icon, shortcut, children }: MenuCheckboxItemProps) {
  const { close } = useMenu();
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      tabIndex={-1}
      aria-disabled={disabled ? true : undefined}
      className="ae-menu__item"
      onPointerMove={(event) => {
        if (!disabled && document.activeElement !== event.currentTarget) event.currentTarget.focus();
      }}
      onClick={() => {
        if (disabled) return;
        onCheckedChange(!checked);
        if (closeOnSelect) close(true);
      }}
    >
      <span className="ae-menu__check">{checked && <CheckIcon size={16} />}</span>
      {icon !== undefined && <span className="ae-menu__icon">{icon}</span>}
      <span className="ae-menu__label">{children}</span>
      {shortcut !== undefined && <span className="ae-menu__shortcut">{shortcut}</span>}
    </button>
  );
}

export interface MenuRadioItemProps extends ItemBaseProps {
  checked: boolean;
  onSelect: () => void;
  /** Default true: choosing an option usually ends the interaction. */
  closeOnSelect?: boolean;
}

/** One option of a group (put the options of a group in a `role="group"` with a name). */
export function MenuRadioItem({ checked, onSelect, disabled = false, closeOnSelect = true, icon, shortcut, children }: MenuRadioItemProps) {
  const { close } = useMenu();
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={-1}
      aria-disabled={disabled ? true : undefined}
      className="ae-menu__item"
      onPointerMove={(event) => {
        if (!disabled && document.activeElement !== event.currentTarget) event.currentTarget.focus();
      }}
      onClick={() => {
        if (disabled) return;
        onSelect();
        if (closeOnSelect) close(true);
      }}
    >
      <span className="ae-menu__check">{checked && <CheckIcon size={16} />}</span>
      {icon !== undefined && <span className="ae-menu__icon">{icon}</span>}
      <span className="ae-menu__label">{children}</span>
      {shortcut !== undefined && <span className="ae-menu__shortcut">{shortcut}</span>}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="ae-menu__separator" />;
}
