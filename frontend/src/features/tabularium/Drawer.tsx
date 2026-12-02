import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { useStore } from 'zustand';

import { useI18n } from '../../i18n/react';
import { chatStore } from '../../store/chatStore';
import { TABULARIUM_WIDTH_MAX, TABULARIUM_WIDTH_MIN, uiStore, type TabulariumTab } from '../../store/uiStore';
import { Drawer } from '../../ui/Drawer';
import './tabularium.css';
import { ParticipantsTab, type ParticipantsTabProps } from './participants/ParticipantsTab';
import { TabulariumTabs, type TabulariumTabDef } from './Tabs';

const STORE_TABS: readonly string[] = ['chat', 'files', 'participants', 'assistant'] satisfies TabulariumTab[];
const isStoreTab = (id: string): id is TabulariumTab => STORE_TABS.includes(id);

/** Keyboard resize step of the separator (px); Shift multiplies it. */
export const TABULARIUM_RESIZE_STEP = 16;
/** Share of the viewport the drawer may take at most on non-mobile viewports (the rest is the Spatium grid). */
export const TABULARIUM_MAX_VIEWPORT_SHARE = 0.5;
/** Effective maximum width for a viewport of `viewportWidth` px: the spec maximum, reduced to the viewport share, never below the spec minimum. */
export function tabulariumMaxFor(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return TABULARIUM_WIDTH_MAX;
  return Math.round(Math.min(TABULARIUM_WIDTH_MAX, Math.max(TABULARIUM_WIDTH_MIN, viewportWidth * TABULARIUM_MAX_VIEWPORT_SHARE)));
}
const clampTo = (w: number, max: number): number => Math.round(Math.min(max, Math.max(TABULARIUM_WIDTH_MIN, w)));

function subscribeViewport(cb: () => void): () => void {
  window.addEventListener('resize', cb);
  return () => {
    window.removeEventListener('resize', cb);
  };
}
const viewportWidth = (): number => window.innerWidth;

export interface TabulariumProps {
  /** Panel of the Chat tab (P4-T12). Default: a minimal placeholder. */
  chatPanel?: ReactNode;
  /** Panel of the Files tab (P4-T13). Default: a minimal placeholder. */
  filesPanel?: ReactNode;
  /** Props of the Participants tab (row actions slot, rename callback, client info lookup). */
  participants?: ParticipantsTabProps;
  /** Additional tabs appended after Participants (AI when `ai.enabled`, D-04). Selected through local state: `uiStore` knows only chat|files|participants. */
  extraTabs?: readonly TabulariumTabDef[];
  /** Badge counters by tab id for tabs without a built-in source (Chat is read from `chatStore.unread`). */
  badges?: Readonly<Record<string, number>>;
}

/**
 * Tabularium (Brand: drawer of chat + P2P files, 340 px, `border-left: 1px solid --border-subtle`). Open state, active tab and
 * width live in `uiStore`. Wide viewports: non-modal `complementary` landmark next to the Spatium grid. `uiStore.layout.mobile`:
 * full-screen modal sheet with focus trap. Focus moves in on open and returns to the opener on close; Escape closes it.
 *
 * CSP: the dynamic width is the custom property `--ae-drawer-width`, set through the CSSOM (`style.setProperty`, allowed
 * without `style-src 'unsafe-inline'`) by a layout effect; no `style` attribute is ever rendered into the HTML.
 */
export function Tabularium({ chatPanel, filesPanel, participants, extraTabs = [], badges = {} }: TabulariumProps) {
  const { t, dir } = useI18n();
  const open = useStore(uiStore, (s) => s.tabularium.open);
  const storeTab = useStore(uiStore, (s) => s.tabularium.tab);
  const width = useStore(uiStore, (s) => s.tabularium.width);
  const mobile = useStore(uiStore, (s) => s.layout.mobile);
  const chatUnread = useStore(chatStore, (s) => Object.values(s.unread).reduce((a, b) => a + b, 0));

  // An extra tab (not representable in uiStore) is local state; an external openTabularium(tab) takes over again.
  const [extra, setExtra] = useState<string | null>(null);
  const [seenStoreTab, setSeenStoreTab] = useState(storeTab);
  if (seenStoreTab !== storeTab) {
    setSeenStoreTab(storeTab);
    setExtra(null);
  }
  const active = extra ?? storeTab;

  const onSelect = useCallback((id: string) => {
    if (isStoreTab(id)) {
      setExtra(null);
      uiStore.getState().openTabularium(id);
    } else {
      setExtra(id);
    }
  }, []);
  const close = useCallback(() => {
    uiStore.getState().closeTabularium();
  }, []);

  const tabs: TabulariumTabDef[] = [
    { id: 'chat', label: t('Chat', { ns: 'labels' }), badge: chatUnread + (badges['chat'] ?? 0), panel: chatPanel ?? <Placeholder text={t('Chat is not available yet.', { ns: 'labels' })} /> },
    { id: 'files', label: t('Files', { ns: 'labels' }), badge: badges['files'] ?? 0, panel: filesPanel ?? <Placeholder text={t('File sharing is not available yet.', { ns: 'labels' })} /> },
    { id: 'participants', label: t('Participants', { ns: 'labels' }), badge: badges['participants'] ?? 0, panel: <ParticipantsTab {...participants} /> },
    ...extraTabs.map((tab) => ({ ...tab, badge: (tab.badge ?? 0) + (badges[tab.id] ?? 0) })),
  ];

  const max = tabulariumMaxFor(useSyncExternalStore(subscribeViewport, viewportWidth, () => 0));
  const wrapperRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    wrapperRef.current?.style.setProperty('--ae-drawer-width', `${width}px`);
  }, [width, open]);

  return (
    <div ref={wrapperRef} className="ae-tabularium" translate="no" data-open={open && !mobile ? '' : undefined}>
      {open && !mobile && <ResizeHandle wrapperRef={wrapperRef} width={width} max={max} rtl={dir === 'rtl'} onClose={close} />}
      <Drawer
        open={open}
        onClose={close}
        modal={mobile}
        title={t('Tabularium', { ns: 'labels' })}
        closeLabel={t('Close panel', { ns: 'buttons' })}
        translate="no" // chat, names and files are the participants' own words: no in-page translator
        {...(mobile ? { className: 'ae-tabularium__sheet' } : {})}
      >
        <TabulariumTabs
          tabs={tabs}
          active={active}
          onSelect={onSelect}
          label={t('Tabularium sections', { ns: 'labels' })}
          badgeLabel={(count) => t('{{count}} unread', { ns: 'labels', vars: { count } })}
        />
      </Drawer>
    </div>
  );
}

/** Pointer capture keeps the drag alive outside the separator; not every environment implements it. */
function capture(el: HTMLElement, pointerId: number, on: boolean): void {
  try {
    if (on) el.setPointerCapture(pointerId);
    else el.releasePointerCapture(pointerId);
  } catch {
    /* unsupported or the pointer is already gone */
  }
}

function Placeholder({ text }: { text: string }) {
  return <p className="ae-tabularium__placeholder">{text}</p>;
}

interface ResizeHandleProps {
  wrapperRef: RefObject<HTMLDivElement | null>;
  width: number;
  /** Effective maximum for the current viewport. */
  max: number;
  rtl: boolean;
  onClose: () => void;
}

/**
 * Separator between the grid and the drawer. Pointer: the width follows the pointer live through the CSS custom property and
 * is committed (validated and persisted by `uiStore.setTabulariumWidth`) on release. Keyboard: Left/Right (mirrored in RTL),
 * Shift for big steps, Home/End for the limits; every key press commits immediately.
 */
function ResizeHandle({ wrapperRef, width, max, rtl, onClose }: ResizeHandleProps) {
  const { t } = useI18n();
  const drag = useRef<{ startX: number; startWidth: number; current: number } | null>(null);
  // Edge of the drawer faces the grid at its inline start: moving the pointer towards the grid (left in LTR) widens it.
  const growSign = rtl ? -1 : 1;
  const sepRef = useRef<HTMLDivElement>(null);
  const shown = Math.min(width, max);
  const valueText = (w: number) => t('{{width}} pixels wide', { ns: 'labels', vars: { width: w } });
  const showWidth = (w: number) => {
    wrapperRef.current?.style.setProperty('--ae-drawer-width', `${w}px`);
    sepRef.current?.setAttribute('aria-valuenow', String(w));
    sepRef.current?.setAttribute('aria-valuetext', valueText(w));
  };
  // A drag never outlives the component.
  useEffect(
    () => () => {
      drag.current = null;
    },
    [],
  );

  const commit = (next: number) => {
    uiStore.getState().setTabulariumWidth(clampTo(next, max));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    drag.current = { startX: event.clientX, startWidth: shown, current: shown };
    capture(event.currentTarget, event.pointerId, true);
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d === null) return;
    // Button released without a pointerup reaching us (window switch, capture lost): the drag is over.
    if (event.buttons === 0) {
      cancel();
      return;
    }
    d.current = clampTo(d.startWidth + (d.startX - event.clientX) * growSign, max);
    showWidth(d.current);
  };
  const cancel = () => {
    if (drag.current === null) return;
    drag.current = null;
    showWidth(shown);
  };
  const end = (event: PointerEvent<HTMLDivElement>, apply: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (d === null) return;
    capture(event.currentTarget, event.pointerId, false);
    if (apply) commit(d.current);
    else showWidth(shown);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = TABULARIUM_RESIZE_STEP * (event.shiftKey ? 4 : 1);
    // Visual "left" widens in LTR; in RTL the drawer is on the left and visual "right" widens it.
    const widen = rtl ? 'ArrowRight' : 'ArrowLeft';
    const narrow = rtl ? 'ArrowLeft' : 'ArrowRight';
    if (event.key === widen) commit(shown + step);
    else if (event.key === narrow) commit(shown - step);
    else if (event.key === 'Home') commit(TABULARIUM_WIDTH_MIN);
    else if (event.key === 'End') commit(max);
    else if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    } else return;
    event.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('Resize panel', { ns: 'labels' })}
      aria-valuenow={shown}
      aria-valuetext={valueText(shown)}
      aria-valuemin={TABULARIUM_WIDTH_MIN}
      aria-valuemax={max}
      ref={sepRef}
      tabIndex={0}
      className="ae-tabularium__resize"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => {
        end(e, true);
      }}
      onPointerCancel={(e) => {
        end(e, false);
      }}
      onLostPointerCapture={cancel}
      onKeyDown={onKeyDown}
    />
  );
}
