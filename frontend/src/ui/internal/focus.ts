import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
].join(',');

/** Tabbable descendants in DOM order (negative tabindex, `hidden` and `inert` subtrees excluded). */
export function getTabbable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => {
    if (element.tabIndex < 0) return false;
    if (element.closest('[hidden], [inert]') !== null) return false;
    return true;
  });
}

/** Active traps, oldest first: only the newest one reacts to Escape (a Dialog opened from a Dialog). */
const trapStack: HTMLElement[] = [];

/**
 * Keeps keyboard focus inside `containerRef` while `active`: Tab and Shift+Tab wrap around, and focus that escapes
 * by other means (script, pointer on an inert area) is pulled back. On activation, focus moves to `initialFocus`
 * (when given and inside), else to the first tabbable element, else to the container itself (which needs tabindex -1).
 * On deactivation, focus returns to the element that had it before. With `inertOutside`, the rest of the page is
 * inert (see `makeOthersInert`) for as long as the trap is active.
 *
 * `onEscape` is called when Escape reaches the document (so it works even when focus was lost to `<body>` after the
 * focused element unmounted), only for the newest trap, and only if nothing inside handled the key first (a Menu or a
 * Tooltip inside the layer stops the event or prevents default, and then the layer stays open).
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  initialFocus?: RefObject<HTMLElement | null>,
  inertOutside = false,
  onEscape?: () => void,
): void {
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!active || container === null) return;

    // Order matters: remember the opener first (making its subtree inert blurs it), then isolate, then move focus in;
    // on the way out undo the isolation first (an inert element cannot take focus back), then restore focus.
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const releaseInert = inertOutside ? makeOthersInert(container) : null;
    trapStack.push(container);
    const target = initialFocus?.current;
    if (target !== undefined && target !== null && container.contains(target)) target.focus();
    else (getTabbable(container)[0] ?? container).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Escape that cancels an IME composition belongs to the input method, not to the layer.
        if (!event.isComposing && !event.defaultPrevented && trapStack[trapStack.length - 1] === container && escapeRef.current !== undefined) {
          event.stopPropagation();
          escapeRef.current();
        }
        return;
      }
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      if (document.activeElement instanceof Node && isInsideNewerLayer(container, document.activeElement)) return;
      const tabbable = getTabbable(container);
      const first = tabbable[0];
      const last = tabbable[tabbable.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        container.focus();
        return;
      }
      const current = document.activeElement;
      if (event.shiftKey && (current === first || current === container || !container.contains(current))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (current === last || !container.contains(current))) {
        event.preventDefault();
        first.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !container.contains(event.target) && !isInsideNewerLayer(container, event.target)) {
        (getTabbable(container)[0] ?? container).focus();
      }
    };

    // Tab is handled while capturing (before the page's own handlers); Escape while bubbling, so that a Menu or a
    // Tooltip inside the layer, which consume Escape, get the key first.
    const onEscapeKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onKeyDown(event);
    };
    const onTabKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab') onKeyDown(event);
    };
    document.addEventListener('keydown', onTabKey, true);
    document.addEventListener('keydown', onEscapeKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onTabKey, true);
      document.removeEventListener('keydown', onEscapeKey);
      document.removeEventListener('focusin', onFocusIn);
      const index = trapStack.lastIndexOf(container);
      if (index >= 0) trapStack.splice(index, 1);
      releaseInert?.();
      if (previous?.isConnected === true) previous.focus();
    };
  }, [containerRef, active, initialFocus, inertOutside]);
}

/** A modal opened on top of this one (a Dialog from a Dialog) owns the focus: the older trap must not steal it. */
function isInsideNewerLayer(container: HTMLElement, target: Node): boolean {
  const mine = container.closest('.ae-portal');
  const element = target instanceof Element ? target : target.parentElement;
  const theirs = element?.closest('.ae-portal') ?? null;
  if (mine === null || theirs === null || mine === theirs) return false;
  return Boolean(mine.compareDocumentPosition(theirs) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * Makes every other child of `<body>` `inert` (not focusable, hidden from assistive technology), except persistent
 * layers (`<Portal persistent>`) and what was already inert. Returns the undo: only what this call touched is restored.
 */
function makeOthersInert(container: HTMLElement): () => void {
  const own = container.closest('.ae-portal') ?? container;
  const touched: Element[] = [];
  for (const child of Array.from(document.body.children)) {
    if (child === own || child.contains(own) || child.hasAttribute('data-ae-persistent') || child.hasAttribute('inert')) continue;
    child.setAttribute('inert', '');
    touched.push(child);
  }
  return () => {
    for (const element of touched) element.removeAttribute('inert');
  };
}

/** Locks page scroll behind a modal; counted so that stacked modals restore it only once. */
let scrollLocks = 0;
let previousOverflow = '';
export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    if (scrollLocks === 0) {
      previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    scrollLocks += 1;
    return () => {
      scrollLocks -= 1;
      if (scrollLocks === 0) document.body.style.overflow = previousOverflow;
    };
  }, [active]);
}
