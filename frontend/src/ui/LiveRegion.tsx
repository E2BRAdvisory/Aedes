import { useSyncExternalStore } from 'react';

import './base.css';
import { Portal } from './internal/Portal';
import { cx } from './internal/cx';
import { announcer as defaultAnnouncer, type Announcer, type Politeness } from './announcer';

export interface LiveRegionProps {
  /** Text to announce. Changing it makes assistive technology speak the new text. */
  message: string;
  /** `polite` (`role="status"`, waits) or `assertive` (`role="alert"`, interrupts). Default `polite`. */
  politeness?: Politeness;
  /** Speak the whole region on change instead of only the diff. Default true. */
  atomic?: boolean;
  /** Render the text on screen too (default: visually hidden, still announced). */
  visible?: boolean;
  className?: string;
}

/**
 * A live region. It must already be in the DOM when its text changes, so mount it once and update `message`
 * (it renders even when `message` is empty).
 */
export function LiveRegion({ message, politeness = 'polite', atomic = true, visible = false, className }: LiveRegionProps) {
  return (
    <div role={politeness === 'assertive' ? 'alert' : 'status'} aria-live={politeness} aria-atomic={atomic} className={cx(!visible && 'ae-visually-hidden', className)}>
      {message}
    </div>
  );
}

/** Zero-width marker appended on alternate announcements: identical consecutive messages are still re-spoken. */
const REPEAT_MARK = String.fromCharCode(0x200b);

/**
 * Mounts the polite and assertive live regions fed by an announcer (default: the application one) in a persistent
 * layer, so that announcements are still spoken while a modal dialog makes the rest of the page inert.
 * Render it once near the root.
 */
export function LiveAnnouncer({ announcer = defaultAnnouncer }: { announcer?: Announcer }) {
  const state = useSyncExternalStore(announcer.subscribe, announcer.getSnapshot, announcer.getSnapshot);
  const text = (entry: { message: string; sequence: number }) => (entry.sequence % 2 === 0 || entry.message === '' ? entry.message : `${entry.message}${REPEAT_MARK}`);
  return (
    <Portal persistent>
      <LiveRegion politeness="polite" message={text(state.polite)} />
      <LiveRegion politeness="assertive" message={text(state.assertive)} />
    </Portal>
  );
}
