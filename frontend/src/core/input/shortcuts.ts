/**
 * Keyboard shortcuts (plain TypeScript, no React): a declarative registry `{ key, action, when }` served by ONE
 * `keydown` and ONE `keyup` listener on the document, removed by `dispose()`.
 *
 * Matching uses `event.key` (the character the user sees on the keycap), not `event.code` (the physical position):
 * on AZERTY or Dvorak "a" must mean the key labelled "a". Only when `key` is not an ASCII letter (a Cyrillic or Greek
 * layout, where no Latin letter is produced at all) the physical `code` (`KeyA`) is used as a fallback.
 *
 * The controller stays out of the way: it never acts while the user types (inputs, text-like roles), while a modal
 * dialog or a menu is open (focus is trapped there), during IME composition, with Ctrl/Meta/Alt/Shift held (browser and
 * OS shortcuts, capital letters), on auto-repeat; and it calls `preventDefault()` only when an action really ran.
 * Actions without a handler (feature off, role without rights) are skipped silently.
 *
 * `hold` entries (push-to-talk) are press-and-hold: `handler('down')` on the first keydown, `handler('up')` on the
 * keyup, and ALWAYS on `releaseAll()` / window blur / hidden page / dispose, whatever the focus is by then.
 */

export type ShortcutPhase = 'down' | 'up';

export interface ShortcutDef {
  /** `event.key` value, lower case (`'a'`, `' '` for the space bar). */
  readonly key: string;
  /** Stable action id (the handlers table is keyed by it). */
  readonly action: string;
  /** Extra condition evaluated at key time; false = the key is left alone. */
  readonly when?: () => boolean;
  /** Press-and-hold semantics (handler receives `'down'` then `'up'`). */
  readonly hold?: boolean;
  /**
   * The key is ignored while an element that uses it itself has the focus (the space bar "clicks" a button, toggles a
   * switch or a checkbox). Default false.
   */
  readonly yieldToControls?: boolean;
  /** Ignores the master switch and the per-action switches (the entry has its own: push-to-talk has its setting). */
  readonly alwaysOn?: boolean;
}

export type ShortcutHandler = (phase: ShortcutPhase) => void | Promise<void>;
export type ShortcutHandlers = Readonly<Record<string, ShortcutHandler | undefined>>;

/** The shortcut table. Letters per 01 parity row "Keyboard shortcuts (a,v,s,h,c,o,x,r,e,k,w,d)"; actions are an Aedes choice. */
export const SHORTCUT_DEFS: readonly ShortcutDef[] = Object.freeze([
  { key: 'a', action: 'mic' }, // Audio
  { key: 'v', action: 'cam' }, // Video
  { key: 's', action: 'screen' }, // Screen share
  { key: 'h', action: 'hand' }, // Hand
  { key: 'c', action: 'chat' }, // Chat (Tabularium)
  { key: 'o', action: 'settings' }, // Options
  { key: 'x', action: 'leave' }, // eXit (the handler asks for confirmation)
  { key: 'r', action: 'record' }, // Record
  { key: 'e', action: 'emoji' }, // Emoji reactions
  { key: 'k', action: 'shortcuts' }, // Keyboard help
  { key: 'w', action: 'whiteboard' }, // Whiteboard
  { key: 'd', action: 'editor' }, // Document editor
]);

/** Push-to-talk: the space bar, held. Registered by the push-to-talk controller, not part of the letter table. */
export const PTT_ACTION = 'ptt';
export const PTT_DEF: ShortcutDef = Object.freeze({ key: ' ', action: PTT_ACTION, hold: true, yieldToControls: true, alwaysOn: true });

const TYPING_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="searchbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
].join(',');

/** Elements that act on the space bar themselves. */
const CONTROL_SELECTOR = [
  'button',
  'a[href]',
  'summary',
  '[role="button"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="link"]',
].join(',');

const MODAL_SELECTOR = '[aria-modal="true"], dialog[open]';
const MENU_SELECTOR = '[role="menu"], [role="listbox"]';

/** Not hidden by `hidden`, `aria-hidden`, or `display:none` on the element or an ancestor. */
export function isVisible(element: Element): boolean {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function' && getComputedStyle(node).display === 'none') return false;
  }
  return true;
}

/** A visible modal dialog exists in the document. */
export function hasOpenModal(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(MODAL_SELECTOR)).some(isVisible);
}

function elementOf(node: EventTarget | null | undefined): Element | null {
  return typeof Element !== 'undefined' && node instanceof Element ? node : null;
}

/** The element the key goes to: the innermost one of the composed path (shadow DOM), else the target. */
function keyTarget(event: KeyboardEvent, doc: Document): Element | null {
  return elementOf(event.composedPath()[0]) ?? elementOf(event.target) ?? doc.activeElement;
}

/** True when the focus is in something the user types in or adjusts with the keyboard. */
export function isTypingTarget(element: Element | null): boolean {
  return element !== null && element.closest(TYPING_SELECTOR) !== null;
}

/** True when the element is a control for which the space bar means "click". */
export function isActivatableControl(element: Element | null): boolean {
  return element !== null && element.closest(CONTROL_SELECTOR) !== null;
}

/**
 * The keyboard belongs to a popup: a visible modal dialog anywhere, a visible menu anywhere (menus exist in the DOM only
 * while open), or the focus inside a visible menu/listbox (a select popup; a permanent listbox without focus does not count).
 */
export function isInsideModalOrMenu(element: Element | null, doc: Document): boolean {
  if (hasOpenModal(doc)) return true;
  if (Array.from(doc.querySelectorAll('[role="menu"]')).some(isVisible)) return true;
  const holder = element?.closest(MENU_SELECTOR) ?? null;
  return holder !== null && isVisible(holder);
}

/** The key as the registry names it, or `null` when the event carries no usable key. */
export function normalizeKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string | null {
  const key = event.key;
  if (key === ' ' || key === 'Spacebar') return ' ';
  if (key.length === 1) {
    const lower = key.toLowerCase();
    if (/^[a-z0-9]$/.test(lower)) return lower;
    // non-Latin layout: fall back to the physical key
    const match = /^Key([A-Z])$/.exec(event.code);
    if (match?.[1] !== undefined && (lower.codePointAt(0) ?? 0) > 0x7f) return match[1].toLowerCase();
    return lower;
  }
  return null;
}

export interface ShortcutControllerOptions {
  /** Default `document`. */
  doc?: Document;
  /** Default `window` of the document (blur). */
  win?: Window;
  defs?: readonly ShortcutDef[];
  handlers?: ShortcutHandlers;
  /** Master switch (the "keyboard shortcuts" setting). Default true. */
  enabled?: boolean;
  /** Last-resort veto, evaluated on every candidate key (for example "a panel of mine owns the keyboard"). */
  suppress?: () => boolean;
  /** Called when a handler throws or rejects (the controller never lets it escape). */
  onError?: (action: string, error: unknown) => void;
}

export interface ShortcutController {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** Per-action switch; unknown actions are accepted (the table may grow). */
  setActionEnabled(action: string, enabled: boolean): void;
  isActionEnabled(action: string): boolean;
  /** Replaces the handlers table. Actions without a handler are no-ops. */
  setHandlers(handlers: ShortcutHandlers): void;
  /** Adds or replaces entries of the registry (same `key` + `action` replaces). Returns the removal function. */
  register(def: ShortcutDef): () => void;
  /** Releases every held key (calls `'up'`), whatever the reason. */
  releaseAll(): void;
  /** Actions currently held. */
  held(): readonly string[];
  dispose(): void;
}

export function createShortcutController(options: ShortcutControllerOptions = {}): ShortcutController {
  const doc = options.doc ?? document;
  const win = options.win ?? doc.defaultView ?? window;
  let defs: ShortcutDef[] = [...(options.defs ?? SHORTCUT_DEFS)];
  let handlers: ShortcutHandlers = options.handlers ?? {};
  let enabled = options.enabled ?? true;
  const disabledActions = new Set<string>();
  const heldDefs = new Map<string, ShortcutDef>(); // normalized key -> def
  let disposed = false;

  const run = (def: ShortcutDef, phase: ShortcutPhase): void => {
    const handler = handlers[def.action];
    if (handler === undefined) return;
    try {
      const result = handler(phase);
      if (result instanceof Promise) {
        result.catch((error: unknown) => {
          options.onError?.(def.action, error);
        });
      }
    } catch (error) {
      options.onError?.(def.action, error);
    }
  };

  const allowed = (def: ShortcutDef): boolean => {
    if (def.alwaysOn !== true && (!enabled || disabledActions.has(def.action))) return false;
    if (handlers[def.action] === undefined) return false;
    try {
      return def.when?.() ?? true;
    } catch {
      return false;
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (disposed) return;
    const key = normalizeKey(event);
    if (key === null) return;
    const holding = heldDefs.get(key);
    if (holding !== undefined) {
      // auto-repeat of a held key: keep it from scrolling or clicking, and do not re-trigger
      if (event.repeat || event.isComposing) event.preventDefault();
      return;
    }
    if (event.defaultPrevented) return;
    // keyCode 229 is how some browsers still report IME input when isComposing is false
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- see above
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.repeat) return;
    const def = defs.find((d) => d.key === key && allowed(d));
    if (def === undefined) return;
    const target = keyTarget(event, doc);
    if (isTypingTarget(target) || isTypingTarget(doc.activeElement)) return;
    if (isInsideModalOrMenu(target, doc)) return;
    if (def.yieldToControls === true && (isActivatableControl(target) || isActivatableControl(doc.activeElement))) return;
    if (options.suppress?.() === true) return;
    event.preventDefault();
    if (def.hold === true) heldDefs.set(key, def);
    run(def, 'down');
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    if (disposed) return;
    const key = normalizeKey(event);
    if (key === null) return;
    const def = heldDefs.get(key);
    if (def === undefined) return;
    // release is unconditional: focus, modifiers or IME state may have changed since the keydown
    heldDefs.delete(key);
    event.preventDefault();
    run(def, 'up');
  };

  const releaseAll = (): void => {
    for (const [key, def] of [...heldDefs]) {
      heldDefs.delete(key);
      run(def, 'up');
    }
  };
  const onBlur = (): void => {
    releaseAll();
  };
  const onVisibility = (): void => {
    if (doc.visibilityState === 'hidden') releaseAll();
  };

  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', onBlur);
  doc.addEventListener('visibilitychange', onVisibility);

  return {
    setEnabled(next) {
      enabled = next;
    },
    isEnabled: () => enabled,
    setActionEnabled(action, on) {
      if (on) disabledActions.delete(action);
      else {
        disabledActions.add(action);
        for (const [key, def] of [...heldDefs]) {
          if (def.action !== action) continue;
          heldDefs.delete(key);
          run(def, 'up');
        }
      }
    },
    isActionEnabled: (action) => !disabledActions.has(action),
    setHandlers(next) {
      handlers = next;
    },
    register(def) {
      defs = [...defs.filter((d) => !(d.key === def.key && d.action === def.action)), def];
      return () => {
        defs = defs.filter((d) => d !== def);
      };
    },
    releaseAll,
    held: () => [...heldDefs.values()].map((d) => d.action),
    dispose() {
      if (disposed) return;
      releaseAll();
      disposed = true;
      doc.removeEventListener('keydown', onKeyDown);
      doc.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      doc.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
