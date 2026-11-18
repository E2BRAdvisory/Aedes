import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { useRoomStore } from '../../store/roomStore';
import { CamButton, SwapCameraButton } from './CamButton';
import { DeviceMenu } from './DeviceMenu';
import { HandButton } from './HandButton';
import { LeaveButton, type LeaveButtonProps } from './LeaveButton';
import { MicButton } from './MicButton';
import { MoreMenu, moreMenuIsEmpty, type MoreMenuSlot, type OverflowControls } from './MoreMenu';
import { ScreenButton } from './ScreenButton';
import { useMediaSupport } from './controls';
import { useDockMetrics } from './useDockMetrics';
import { useElementWidth } from './useElementWidth';
import './Instrumenta.css';

export interface DockProps {
  /** Button flags from config / brand: `false` hides a button (`mic`, `cam`, `screen`, `hand`, `swapCamera`, `more`, `leave`) or a `slots` entry by id. */
  buttons?: Readonly<Record<string, boolean | undefined>>;
  /** Panels and actions of later phases, shown in the "More" menu. Memoise the array. */
  slots?: readonly MoreMenuSlot[];
  /** Forwarded to `LeaveButton`. */
  onLeft?: LeaveButtonProps['onLeft'];
  onLeaveForAll?: LeaveButtonProps['onLeaveForAll'];
  confirmLeave?: boolean;
}

const ITEM_SELECTOR = '[data-dock-item]:not(:disabled)';

/**
 * Instrumenta: the control dock (`role="toolbar"`, one tab stop, arrows move, mirrored in RTL). It only reads the
 * stores and calls `services`; it never re-renders for audio levels (each control selects its own boolean).
 */
export function Dock({ buttons = {}, slots = [], onLeft, onLeaveForAll, confirmLeave = false }: DockProps) {
  const { t, dir } = useI18n();
  const support = useMediaSupport();
  const features = useRoomStore((s) => s.serverInfo?.features);
  const hasMic = useMediaStore((s) => s.devices.audioinput.length > 0 || (support.speaker && s.devices.audiooutput.length > 0));
  const hasCam = useMediaStore((s) => s.devices.videoinput.length > 0);
  const swapPossible = useMediaStore((s) => s.devices.videoinput.length > 1 && s.recording.state === 'idle');

  const wrapRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLElement | null>(null);
  const width = useElementWidth(wrapRef);
  const metrics = useDockMetrics(wrapRef, toolbarRef, width);

  const on = (id: string): boolean => buttons[id] !== false;
  const showMic = on('mic');
  const showCam = on('cam');
  const showScreen = on('screen') && support.screen;
  const showHand = on('hand');
  const showSwap = on('swapCamera') && swapPossible;
  const showLeave = on('leave');

  const count = (secondary: boolean): number => {
    let controls = (showMic ? 1 : 0) + (showCam ? 1 : 0) + (showLeave ? 1 : 0) + 1; // + More
    const smalls = (showMic && hasMic ? 1 : 0) + (showCam && hasCam ? 1 : 0);
    if (secondary) controls += (showScreen ? 1 : 0) + (showHand ? 1 : 0) + (showSwap ? 1 : 0);
    return controls * metrics.control + smalls * metrics.small + (controls + smalls - 1) * metrics.gap + metrics.chrome;
  };
  const narrow = width > 0 && width < count(true);
  const overflow: OverflowControls = { screen: narrow && showScreen, hand: narrow && showHand, swap: narrow && showSwap };
  const showMore = on('more') && !moreMenuIsEmpty(slots, buttons, features, overflow);

  // Roving tabindex: exactly one item is a tab stop. Applied imperatively because items come and go on their own.
  const rove = useCallback(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const items = Array.from(toolbar.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
    const active = activeRef.current !== null && items.includes(activeRef.current) ? activeRef.current : (items[0] ?? null);
    activeRef.current = active;
    for (const item of items) item.tabIndex = item === active ? 0 : -1;
  }, []);
  useLayoutEffect(rove);
  useEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(rove);
    observer.observe(toolbar, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    return () => {
      observer.disconnect();
    };
  }, [rove]);

  const itemOf = (target: EventTarget): HTMLElement | null => (target instanceof HTMLElement && toolbarRef.current?.contains(target) === true ? target.closest<HTMLElement>('[data-dock-item]') : null);

  const onFocus = (event: React.FocusEvent<HTMLDivElement>): void => {
    const item = itemOf(event.target);
    if (item) {
      activeRef.current = item;
      rove();
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // React events bubble out of portals: menus open from the dock must not move the toolbar focus.
    const current = itemOf(event.target);
    if (!current || event.altKey || event.ctrlKey || event.metaKey) return;
    const items = Array.from(toolbarRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
    const index = items.indexOf(current);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowLeft': {
        const forward = (event.key === 'ArrowRight') !== (dir === 'rtl');
        next = (index + (forward ? 1 : -1) + items.length) % items.length;
        break;
      }
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <div ref={wrapRef} className="ins-dock-wrap">
      <div ref={toolbarRef} role="toolbar" aria-label={t('Call controls')} aria-orientation="horizontal" className="ins-dock" onKeyDown={onKeyDown} onFocus={onFocus}>
        {showMic && (
          <div className="ins-dock__group">
            <MicButton />
            <DeviceMenu kinds={support.speaker ? ['mic', 'speaker'] : ['mic']} label={t('Choose audio devices', { ns: 'tooltips' })} testId="dock-mic-menu" />
          </div>
        )}
        {showCam && (
          <div className="ins-dock__group">
            <CamButton />
            <DeviceMenu kinds={['cam']} label={t('Choose camera', { ns: 'tooltips' })} testId="dock-cam-menu" />
          </div>
        )}
        {showSwap && !narrow && <SwapCameraButton />}
        {showScreen && !narrow && <ScreenButton />}
        {showHand && !narrow && <HandButton />}
        {showMore && <MoreMenu slots={slots} flags={buttons} overflow={overflow} />}
        {showLeave && <span role="separator" aria-orientation="vertical" className="ins-dock__separator" />}
        {showLeave && <LeaveButton {...(onLeft ? { onLeft } : {})} {...(onLeaveForAll ? { onLeaveForAll } : {})} confirm={confirmLeave} />}
      </div>
    </div>
  );
}
