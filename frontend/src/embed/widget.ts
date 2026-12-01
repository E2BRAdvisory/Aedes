/**
 * The support widget (separate entry point, `/embed/widget.js`, public URL): a launcher on the embedding page that opens the
 * support room in a panel (an iframe of the room), or in its own window (`?aedes_widget=1` on `/widget`).
 *
 *   <script src="https://meet.example.org/embed/widget.js" data-aedes-widget data-room="support" data-position="bottom-left"></script>
 *   // or
 *   AedesWidget.create({ domain: 'meet.example.org', room: 'support', theme: 'auto', draggable: true, checkOnlineStatus: true });
 *
 * States: `normal` (panel open), `minimized` (launcher only; the call goes on), `closed` (nothing shown, the room is left).
 * Several widgets can live on one page: each has its own id, state and panel, they stack instead of overlapping and the status
 * poll is shared (`status.ts`). `window.AedesWidget` is the registry (`create`, `init`, `get`, `fromElement`, `list`).
 *
 * Host page CSP: no inline script, no `<style>` needed (the stylesheet is constructed and adopted by the shadow root; the
 * fallback is a style element), no eval. The page needs `frame-src` for the Aedes origin and `img-src https:` for expert
 * images; an image that is blocked is simply left out. The status and brand requests need CORS for the embedding origin on
 * the server; without it the widget works with its options and shows no status.
 */
import { createRoomFrame, type RoomFrame } from './roomFrame';
import { WIDGET_POPUP_PARAM, buildJoinUrl, isValidRoomId, joinSearchParams, parseDomain, toBoolean, type JoinOptions } from './common';
import { subscribeStatus, type RoomStatus } from './status';
import {
  fetchWidgetSection,
  parseJoinInput,
  parseWidgetInput,
  resolveWidgetConfig,
  type WidgetConfig,
  type WidgetExpert,
  type WidgetInput,
  type WidgetState,
} from './widgetConfig';

/** Brand colours of the widget, copied from `public/tokens.css` (a test keeps the two in step). */
export const WIDGET_THEME_VARS = {
  dark: {
    surface: '#1C2026',
    hover: '#242931',
    canvas: '#121417',
    border: 'rgba(242, 239, 233, 0.08)',
    borderStrong: 'rgba(242, 239, 233, 0.16)',
    text: '#F2EFE9',
    textSecondary: '#A39E93',
    muted: '#6E6A61',
    accent: '#389882',
    accentBg: 'rgba(56, 152, 130, 0.14)',
    danger: '#C86D51',
  },
  light: {
    surface: '#E7E3DA',
    hover: '#DCD7CC',
    canvas: '#F2EFE9',
    border: 'rgba(18, 20, 23, 0.10)',
    borderStrong: 'rgba(18, 20, 23, 0.20)',
    text: '#121417',
    textSecondary: '#524F49',
    muted: '#7D7970',
    accent: '#2E7D6B',
    accentBg: 'rgba(46, 125, 107, 0.12)',
    danger: '#C86D51',
  },
} as const;
type ThemeVars = Record<keyof (typeof WIDGET_THEME_VARS)['dark'], string>;

const VAR_NAMES: Record<keyof ThemeVars, string> = {
  surface: '--aw-surface',
  hover: '--aw-hover',
  canvas: '--aw-canvas',
  border: '--aw-border',
  borderStrong: '--aw-border-strong',
  text: '--aw-text',
  textSecondary: '--aw-text-2',
  muted: '--aw-muted',
  accent: '--aw-accent',
  accentBg: '--aw-accent-bg',
  danger: '--aw-danger',
};

/** Texts the widget shows when nobody configured them, and the accessible names of its buttons. */
export interface WidgetLabels {
  title: string;
  subtitle: string;
  online: string;
  offline: string;
  launcher: string;
  minimize: string;
  close: string;
  popup: string;
  move: string;
  noRoom: string;
}
export const DEFAULT_LABELS: WidgetLabels = {
  title: 'Support',
  subtitle: 'Talk to us live',
  online: 'Online',
  offline: 'Offline',
  launcher: 'Talk to support',
  minimize: 'Minimize',
  close: 'Close',
  popup: 'Open in a new window',
  move: 'Move the widget (arrow keys)',
  noRoom: 'The support room is not configured.',
};

export interface AedesWidgetOptions {
  /** `host[:port]` or https URL of the Aedes deployment. */
  domain: string;
  /** Registry id; default `aedes-widget-<n>`. */
  id?: string;
  /** Where the widget lives; default `document.body`. */
  parentNode?: Element;
  /** Read `brand.widget` from `/brand` (default true). */
  brand?: boolean;
  /** Replaces the English texts and accessible names. */
  labels?: Partial<WidgetLabels>;
  /** Called with the URL the room asks the page to open; default `window.location.assign`. */
  onRedirect?: (url: string) => void;
  onStateChange?: (state: WidgetState) => void;
  onStatusChange?: (status: RoomStatus) => void;
  /** Any widget key (`room`, `theme`, `state`, `position`, `draggable`, `buttons`, `experts`, `checkOnlineStatus`, ...) and join option. */
  [key: string]: unknown;
}

const MARGIN = 16;
const GAP = 12;
const LAUNCHER_HEIGHT = 48;
const KEY_STEP = 16;
const BRAND_TIMEOUT_MS = 3000;
const POPUP_FEATURES = 'popup=yes,width=440,height=720,noopener,noreferrer';
const GLYPH = {
  move: String.fromCodePoint(0x283f),
  popup: String.fromCodePoint(0x2197),
  minimize: String.fromCodePoint(0x2013),
  close: String.fromCodePoint(0xd7),
} as const;

const STYLE = `
:host { all: initial; position: fixed; z-index: 2147483000; font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 14px; line-height: 1.4; color: var(--aw-text); }
:host([hidden]) { display: none; }
*, *::before, *::after { box-sizing: border-box; }
button { font: inherit; color: inherit; cursor: pointer; }
:focus-visible { outline: 2px solid var(--aw-accent); outline-offset: 2px; }
.launcher { display: inline-flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 18px; border: 1px solid var(--aw-border-strong); border-radius: 9999px; background: var(--aw-surface); }
.launcher:hover, .icon:hover { background: var(--aw-hover); }
.launcher[hidden], .panel[hidden], .sub[hidden], .experts[hidden] { display: none; }
.dot { flex: none; width: 10px; height: 10px; border-radius: 9999px; background: var(--aw-muted); }
.dot[data-status="online"] { background: var(--aw-accent); }
.dot[data-status="unknown"] { display: none; }
.panel { display: flex; flex-direction: column; width: min(var(--aw-w), calc(100vw - 32px)); height: min(var(--aw-h), calc(100vh - 32px)); border: 1px solid var(--aw-border-strong); border-radius: 16px; background: var(--aw-canvas); overflow: hidden; }
.head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: var(--aw-surface); border-bottom: 1px solid var(--aw-border); }
.who { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; }
.experts { display: flex; }
.experts img { width: 32px; height: 32px; margin-inline-start: -8px; border: 2px solid var(--aw-surface); border-radius: 9999px; object-fit: cover; background: var(--aw-hover); }
.experts img:first-child { margin-inline-start: 0; }
.texts { min-width: 0; }
.title { margin: 0; font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { display: flex; align-items: center; gap: 6px; color: var(--aw-text-2); font-size: 12px; overflow: hidden; white-space: nowrap; }
.icon { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 6px; background: transparent; }
.icon[hidden] { display: none; }
.icon.move { cursor: grab; touch-action: none; }
.icon.move:active { cursor: grabbing; }
.icon.close:hover { color: var(--aw-danger); }
.body { flex: 1; min-height: 0; }
.body iframe { display: block; width: 100%; height: 100%; border: 0; }
.note { margin: 0; padding: 16px; color: var(--aw-text-2); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (prefers-reduced-motion: no-preference) { .launcher, .icon { transition: background-color 120ms; } }
`;

const registry = new Map<string, Widget>();
const byElement = new WeakMap<Element, Widget>();
let sequence = 0;
let scriptOrigin: string | null = null;
const brandSections = new Map<string, Promise<Record<string, unknown>>>();

function brandSection(origin: string): Promise<Record<string, unknown>> {
  let p = brandSections.get(origin);
  if (p === undefined) {
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      ctl.abort();
    }, BRAND_TIMEOUT_MS);
    p = fetchWidgetSection(origin, undefined, ctl.signal).finally(() => {
      clearTimeout(timer);
    });
    brandSections.set(origin, p);
  }
  return p;
}

/** Forgets the brand answers (tests, and a page that wants a fresh read). */
export function resetBrandCache(): void {
  brandSections.clear();
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (className !== undefined) e.className = className;
  return e;
}

function iconButton(doc: Document, className: string, glyph: string): HTMLButtonElement {
  const b = el(doc, 'button', `icon ${className}`);
  b.type = 'button';
  b.textContent = glyph; // a text glyph: nothing to load, takes the colour of the theme
  return b;
}

function nextId(): string {
  let id: string;
  do {
    sequence += 1;
    id = `aedes-widget-${sequence}`;
  } while (registry.has(id));
  return id;
}

/** One widget. Create it with `AedesWidget.create(options)`; it removes everything it added on `destroy()`. */
export class Widget {
  readonly id: string;
  readonly element: HTMLElement;
  readonly origin: string;

  private readonly doc: Document;
  private readonly win: Window;
  private readonly labels: WidgetLabels;
  private readonly explicit: WidgetInput;
  private readonly explicitJoin: JoinOptions;
  private brandInput: WidgetInput = {};
  private cfg: WidgetConfig;
  private current: WidgetState = 'minimized';
  private touched = false;
  private destroyed = false;
  private frame: RoomFrame | null = null;
  private statusValue: RoomStatus = 'unknown';
  private unsubStatus: (() => void) | null = null;
  private statusKey = '';
  private dragged: { left: number; top: number } | null = null;
  private drag: { dx: number; dy: number; id: number } | null = null;
  private readonly cleanups: (() => void)[] = [];
  private readonly options: AedesWidgetOptions;

  private readonly root: HTMLElement;
  private readonly launcher: HTMLButtonElement;
  private readonly launcherText: HTMLSpanElement;
  private readonly launcherDot: HTMLSpanElement;
  private readonly launcherStatus: HTMLSpanElement;
  private readonly panel: HTMLElement;
  private readonly experts: HTMLDivElement;
  private readonly title: HTMLParagraphElement;
  private readonly statusLine: HTMLDivElement;
  private readonly statusDot: HTMLSpanElement;
  private readonly statusText: HTMLSpanElement;
  private readonly moveBtn: HTMLButtonElement;
  private readonly popupBtn: HTMLButtonElement;
  private readonly minimizeBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly body: HTMLDivElement;

  /** @throws TypeError when `domain` or the registry id is not usable */
  constructor(options: AedesWidgetOptions) {
    const origin = parseDomain(options.domain);
    if (origin === null) throw new TypeError('AedesWidget: "domain" must be a host name or an https URL');
    const id = typeof options.id === 'string' && options.id !== '' ? options.id : nextId();
    if (registry.has(id)) throw new TypeError(`AedesWidget: a widget with id "${id}" already exists`);
    const parent = options.parentNode ?? (typeof document === 'undefined' ? null : document.body);
    if (parent === null) throw new TypeError('AedesWidget: no element to attach the widget to');
    this.id = id;
    this.origin = origin;
    this.options = options;
    this.doc = parent.ownerDocument;
    this.win = this.doc.defaultView ?? window;
    this.labels = { ...DEFAULT_LABELS, ...(typeof options.labels === 'object' ? options.labels : {}) };
    this.explicit = parseWidgetInput(options);
    this.explicitJoin = parseJoinInput(options);
    this.cfg = resolveWidgetConfig(this.explicit, { join: this.explicitJoin });
    registry.set(id, this);

    const d = this.doc;
    this.element = el(d, 'div');
    this.element.setAttribute('data-aedes-widget-host', id);
    const shadow = this.element.attachShadow({ mode: 'open' });
    this.installStyles(shadow);

    this.root = el(d, 'div');
    this.panel = el(d, 'section', 'panel');
    this.panel.setAttribute('role', 'region');
    this.panel.tabIndex = -1;
    const head = el(d, 'header', 'head');
    this.moveBtn = iconButton(d, 'move', GLYPH.move);
    this.experts = el(d, 'div', 'experts');
    this.title = el(d, 'p', 'title');
    this.statusLine = el(d, 'div', 'sub');
    this.statusLine.setAttribute('aria-live', 'polite');
    this.statusDot = el(d, 'span', 'dot');
    this.statusDot.setAttribute('aria-hidden', 'true');
    this.statusText = el(d, 'span');
    this.statusLine.append(this.statusDot, this.statusText);
    const texts = el(d, 'div', 'texts');
    texts.append(this.title, this.statusLine);
    const who = el(d, 'div', 'who');
    who.append(this.experts, texts);
    this.popupBtn = iconButton(d, 'popup', GLYPH.popup);
    this.minimizeBtn = iconButton(d, 'minimize', GLYPH.minimize);
    this.closeBtn = iconButton(d, 'close', GLYPH.close);
    head.append(this.moveBtn, who, this.popupBtn, this.minimizeBtn, this.closeBtn);
    this.body = el(d, 'div', 'body');
    this.panel.append(head, this.body);

    this.launcher = el(d, 'button', 'launcher');
    this.launcher.type = 'button';
    this.launcher.setAttribute('aria-expanded', 'false');
    this.launcherDot = el(d, 'span', 'dot');
    this.launcherDot.setAttribute('aria-hidden', 'true');
    this.launcherText = el(d, 'span');
    this.launcherStatus = el(d, 'span', 'sr');
    this.launcher.append(this.launcherDot, this.launcherText, this.launcherStatus);

    this.root.append(this.panel, this.launcher);
    shadow.append(this.root);
    parent.appendChild(this.element);

    this.wire();
    byElement.set(this.element, this);
    this.current = this.cfg.state;
    if (options.brand !== false) this.element.hidden = true; // until /brand answered (or failed): no flash of a disabled widget
    this.render();
    this.applyState(this.current);
    if (options.brand !== false) {
      void brandSection(origin).then((section) => {
        if (this.destroyed) return;
        this.brandInput = parseWidgetInput(section);
        this.element.hidden = false;
        this.recompute();
      });
    }
    layoutAll();
  }

  get state(): WidgetState {
    return this.current;
  }

  get status(): RoomStatus {
    return this.statusValue;
  }

  get config(): Readonly<WidgetConfig> {
    return this.cfg;
  }

  /** Opens the panel (or the window, in popup mode). */
  open(): void {
    if (this.cfg.popup) {
      this.openPopup();
      return;
    }
    this.setState('normal');
  }

  minimize(): void {
    this.setState('minimized');
  }

  /** Hides the widget and leaves the room (the iframe is removed). `open()` brings it back. */
  close(): void {
    this.setState('closed');
  }

  setState(next: WidgetState): void {
    if (this.destroyed) return;
    const before = this.current;
    this.touched = true;
    this.applyState(next);
    // the focus follows an explicit action only: a widget that opens by itself (the brand says so) never takes it from the page
    if (next === 'normal' && before !== 'normal' && this.cfg.enabled) this.panel.focus({ preventScroll: true });
  }

  /** Removes the widget: listeners, timers, status subscription, iframe and DOM. Safe to call twice. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsubStatus?.();
    this.unsubStatus = null;
    this.frame?.destroy();
    this.frame = null;
    for (const c of this.cleanups.splice(0)) c();
    this.element.remove();
    registry.delete(this.id);
    byElement.delete(this.element);
    layoutAll();
  }

  /** The URL of the room in its own window. */
  popupUrl(): string | null {
    if (this.cfg.room === null || !isValidRoomId(this.cfg.room)) return null;
    const q = joinSearchParams(this.cfg.join);
    q.set('room', this.cfg.room);
    q.set(WIDGET_POPUP_PARAM, '1');
    return `${this.origin}/widget?${q.toString()}`;
  }

  /** Corner anchoring (with the stacking offset) until the user moved the widget, then absolute position. */
  placeAt(stackOffset: number): void {
    const s = this.element.style;
    if (this.dragged !== null) {
      s.setProperty('left', `${this.dragged.left}px`);
      s.setProperty('top', `${this.dragged.top}px`);
      s.setProperty('right', 'auto');
      s.setProperty('bottom', 'auto');
      return;
    }
    const [v, h] = this.cfg.position.split('-') as ['top' | 'bottom', 'left' | 'right'];
    s.setProperty('left', 'auto');
    s.setProperty('right', 'auto');
    s.setProperty('top', 'auto');
    s.setProperty('bottom', 'auto');
    s.setProperty(h, `${MARGIN}px`);
    s.setProperty(v, `${MARGIN + stackOffset}px`);
  }

  /** Height the widget takes in a stack. */
  stackHeight(): number {
    if (this.destroyed || this.current === 'closed' || this.element.hidden || !this.cfg.enabled) return 0;
    return this.current === 'normal' ? Math.min(this.cfg.height, Math.max(0, this.win.innerHeight - 2 * MARGIN)) : LAUNCHER_HEIGHT;
  }

  /** Corner of the stack this widget belongs to; empty once the user dragged it away. */
  get stackKey(): string {
    return this.dragged === null ? this.cfg.position : '';
  }

  // ---- internals ----

  private installStyles(shadow: ShadowRoot): void {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = this.doc.createElement('style');
      style.textContent = STYLE;
      shadow.append(style);
    }
  }

  private listen(target: EventTarget, type: string, handler: (e: never) => void): void {
    const h = handler as EventListener;
    target.addEventListener(type, h);
    this.cleanups.push(() => {
      target.removeEventListener(type, h);
    });
  }

  private wire(): void {
    this.listen(this.launcher, 'click', () => {
      this.open();
    });
    this.listen(this.minimizeBtn, 'click', () => {
      this.minimize();
      this.launcher.focus();
    });
    this.listen(this.closeBtn, 'click', () => {
      this.close();
    });
    this.listen(this.popupBtn, 'click', () => {
      this.openPopup();
    });
    this.listen(this.panel, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.cfg.showMinimize) {
        e.stopPropagation();
        this.minimize();
        this.launcher.focus();
      }
    });
    // dragging: pointer capture keeps the events coming while the pointer is over the iframe
    this.listen(this.moveBtn, 'pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || !this.cfg.draggable) return;
      const rect = this.element.getBoundingClientRect();
      this.drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, id: e.pointerId };
      try {
        this.moveBtn.setPointerCapture(e.pointerId);
      } catch {
        /* a synthetic pointer has nothing to capture */
      }
    });
    this.listen(this.moveBtn, 'pointermove', (e: PointerEvent) => {
      if (this.drag === null || e.pointerId !== this.drag.id) return;
      this.moveTo(e.clientX - this.drag.dx, e.clientY - this.drag.dy);
    });
    const end = (e: PointerEvent): void => {
      if (this.drag === null || e.pointerId !== this.drag.id) return;
      this.drag = null;
      try {
        this.moveBtn.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    };
    this.listen(this.moveBtn, 'pointerup', end);
    this.listen(this.moveBtn, 'pointercancel', end);
    this.listen(this.moveBtn, 'keydown', (e: KeyboardEvent) => {
      if (!this.cfg.draggable) return;
      const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
      const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      const d = delta[e.key];
      if (d === undefined) return;
      e.preventDefault();
      const from = this.dragged ?? this.element.getBoundingClientRect();
      this.moveTo(from.left + d[0], from.top + d[1]);
    });
    this.listen(this.win, 'resize', () => {
      if (this.dragged !== null) this.moveTo(this.dragged.left, this.dragged.top);
      else layoutAll();
    });
    if (typeof this.win.matchMedia === 'function') {
      const mq = this.win.matchMedia('(prefers-color-scheme: light)');
      this.listen(mq, 'change', () => {
        this.applyTheme();
      });
    }
  }

  private moveTo(left: number, top: number): void {
    const rect = this.element.getBoundingClientRect();
    const maxLeft = Math.max(MARGIN, this.win.innerWidth - rect.width - MARGIN);
    const maxTop = Math.max(MARGIN, this.win.innerHeight - rect.height - MARGIN);
    this.dragged = { left: Math.min(maxLeft, Math.max(MARGIN, left)), top: Math.min(maxTop, Math.max(MARGIN, top)) };
    this.placeAt(0);
    layoutAll();
  }

  private recompute(): void {
    this.cfg = resolveWidgetConfig(this.brandInput, this.explicit, { join: this.explicitJoin });
    this.render();
    this.applyState(this.touched ? this.current : this.cfg.state);
    layoutAll();
  }

  private render(): void {
    const cfg = this.cfg;
    const L = this.labels;
    const title = cfg.title ?? L.title;
    this.title.textContent = title;
    this.panel.setAttribute('aria-label', title);
    this.launcherText.textContent = cfg.buttonLabel ?? L.launcher;
    this.moveBtn.setAttribute('aria-label', L.move);
    this.moveBtn.hidden = !cfg.draggable;
    this.popupBtn.setAttribute('aria-label', L.popup);
    this.popupBtn.hidden = !cfg.showPopup || this.popupUrl() === null;
    this.minimizeBtn.setAttribute('aria-label', L.minimize);
    this.minimizeBtn.hidden = !cfg.showMinimize;
    this.closeBtn.setAttribute('aria-label', L.close);
    this.closeBtn.hidden = !cfg.showClose;
    this.renderExperts(cfg.experts);
    this.element.style.setProperty('--aw-w', `${cfg.width}px`);
    this.element.style.setProperty('--aw-h', `${cfg.height}px`);
    this.applyTheme();
    this.renderStatus();
    this.syncStatusSubscription();
  }

  private renderExperts(experts: readonly WidgetExpert[]): void {
    this.experts.replaceChildren();
    this.experts.hidden = experts.length === 0;
    for (const ex of experts) {
      const img = this.doc.createElement('img');
      img.src = ex.image; // https only (widgetConfig)
      img.alt = ex.name;
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        img.remove();
      });
      this.experts.append(img);
    }
  }

  private applyTheme(): void {
    const light = typeof this.win.matchMedia === 'function' && this.win.matchMedia('(prefers-color-scheme: light)').matches;
    const theme = this.cfg.theme === 'auto' ? (light ? 'light' : 'dark') : this.cfg.theme;
    const vars: ThemeVars = WIDGET_THEME_VARS[theme];
    for (const key of Object.keys(VAR_NAMES) as (keyof ThemeVars)[]) this.element.style.setProperty(VAR_NAMES[key], vars[key]);
    this.element.setAttribute('data-theme', theme);
  }

  private applyState(next: WidgetState): void {
    if (this.destroyed) return;
    const prev = this.current;
    const state: WidgetState = this.cfg.enabled ? next : 'closed';
    this.current = next;
    if (state === 'normal') {
      this.ensureFrame();
    } else if (state === 'closed') {
      this.frame?.destroy(); // leaving the room: the page inside unloads and closes its connections
      this.frame = null;
      this.body.replaceChildren();
    }
    this.panel.hidden = state !== 'normal';
    this.launcher.hidden = state !== 'minimized';
    this.launcher.setAttribute('aria-expanded', state === 'normal' ? 'true' : 'false');
    this.element.setAttribute('data-state', state);
    this.element.style.setProperty('display', state === 'closed' ? 'none' : '');
    if (prev !== next) {
      layoutAll();
      this.options.onStateChange?.(next);
    }
  }

  private ensureFrame(): void {
    if (this.frame !== null) return;
    const room = this.cfg.room;
    if (room === null || !isValidRoomId(room)) {
      const note = this.doc.createElement('p');
      note.className = 'note';
      note.textContent = this.labels.noRoom;
      this.body.replaceChildren(note);
      return;
    }
    this.body.replaceChildren();
    this.frame = createRoomFrame(this.origin, buildJoinUrl(this.origin, room, this.cfg.join), {
      parent: this.body,
      title: this.cfg.title ?? this.labels.title,
      width: '100%',
      height: '100%',
      onRedirect: this.options.onRedirect,
    });
  }

  private openPopup(): void {
    const url = this.popupUrl();
    if (url === null) return;
    this.win.open(url, `aedes-widget-${this.id}`, POPUP_FEATURES);
  }

  private renderStatus(): void {
    const s = this.statusValue;
    const L = this.labels;
    const text = s === 'online' ? (this.cfg.onlineText ?? L.online) : s === 'offline' ? (this.cfg.offlineText ?? L.offline) : '';
    this.statusText.textContent = text;
    this.statusLine.hidden = text === '';
    this.statusDot.setAttribute('data-status', s);
    this.launcherDot.setAttribute('data-status', s);
    this.launcherStatus.textContent = text === '' ? '' : `, ${text}`;
  }

  private syncStatusSubscription(): void {
    const room = this.cfg.room;
    const valid = room !== null && isValidRoomId(room);
    // the server answers true for brand.widget.room_id alone: any other room (or no brand read) has no status to show
    const want = this.cfg.enabled && this.cfg.checkStatus && valid && room === this.brandInput.room;
    const key = want ? `${room}|${this.cfg.statusIntervalMs}` : '';
    if (key === this.statusKey) return;
    this.unsubStatus?.();
    this.unsubStatus = null;
    this.statusKey = key;
    if (!want) {
      this.statusValue = 'unknown';
      this.renderStatus();
      return;
    }
    this.unsubStatus = subscribeStatus(
      this.origin,
      room,
      (s) => {
        if (this.destroyed || s === this.statusValue) return;
        this.statusValue = s;
        this.renderStatus();
        this.options.onStatusChange?.(s);
      },
      this.cfg.statusIntervalMs,
    );
  }
}

/**
 * Stacks the widgets that share a corner (and were not dragged): each one sits above or below the previous ones, in the order
 * of creation, so several widgets on a page never overlap.
 */
export function layoutAll(): void {
  const used = new Map<string, number>();
  for (const w of registry.values()) {
    const key = w.stackKey;
    if (key === '') {
      w.placeAt(0);
      continue;
    }
    const offset = used.get(key) ?? 0;
    w.placeAt(offset);
    const h = w.stackHeight();
    if (h > 0) used.set(key, offset + h + GAP);
  }
}

/** Widgets described by `data-aedes-widget` elements (the `<script>` tag itself counts). Each element is initialised once. */
export function initWidgets(root: ParentNode = document, defaultOrigin: string | null = scriptOrigin): Widget[] {
  const created: Widget[] = [];
  for (const source of Array.from(root.querySelectorAll<HTMLElement>('[data-aedes-widget]'))) {
    if (byElement.has(source)) continue;
    // a data attribute is text: it cannot carry a callback, an element or the labels of the widget
    const data: Record<string, unknown> = Object.fromEntries(
      Object.entries(source.dataset).filter(([key]) => key !== 'aedesWidget' && !/^on/i.test(key) && key !== 'parentNode' && key !== 'labels'),
    );
    const domain = typeof data['domain'] === 'string' ? data['domain'] : defaultOrigin;
    if (domain === null || parseDomain(domain) === null) continue;
    const idRaw = typeof data['id'] === 'string' && data['id'] !== '' ? data['id'] : undefined;
    delete data['id'];
    const brandOff = toBoolean(data['brand']) === false; // data-brand="false": do not read /brand
    delete data['brand'];
    const options: AedesWidgetOptions = { ...data, domain };
    if (brandOff) options.brand = false;
    if (idRaw !== undefined && !registry.has(idRaw)) options.id = idRaw; // a duplicate id gets a generated one: the other elements still start
    try {
      const widget = new Widget(options);
      byElement.set(source, widget);
      created.push(widget);
    } catch {
      /* an unusable element is skipped; the others still start */
    }
  }
  return created;
}

export function getWidget(id: string): Widget | null {
  return registry.get(id) ?? null;
}

/** The widget created from a `data-aedes-widget` element (or its host element). */
export function getWidgetFromElement(element: Element): Widget | null {
  return byElement.get(element) ?? null;
}

export function listWidgets(): Widget[] {
  return [...registry.values()];
}

export function destroyAllWidgets(): void {
  for (const w of [...registry.values()]) w.destroy();
}

export const AedesWidget = {
  create: (options: AedesWidgetOptions): Widget => new Widget(options),
  init: initWidgets,
  get: getWidget,
  fromElement: getWidgetFromElement,
  list: listWidgets,
  destroyAll: destroyAllWidgets,
} as const;

declare global {
  interface Window {
    AedesWidget?: typeof AedesWidget;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.AedesWidget ??= AedesWidget;
  const script = document.currentScript;
  if (script instanceof HTMLScriptElement && script.src !== '') scriptOrigin = parseDomain(script.src);
  const run = (): void => {
    initWidgets();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
}
