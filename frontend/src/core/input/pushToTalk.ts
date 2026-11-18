/**
 * Push-to-talk (plain TypeScript, no React). The microphone is live only while a "source" is held: the space bar
 * (through the shortcut registry, `keyHandler`) or a long press on the microphone button (`pointerDown`).
 *
 * The controller never touches a track: it calls `press(true|false)`, which the wiring maps onto the engine's PTT gate
 * (`LocalMedia.pttPress`: `track.enabled` flips on the SAME track, so RNNoise and the sender stay untouched and there
 * is nothing to renegotiate). Whether the microphone was wanted before is the engine's business (`micWanted`): it is
 * restored by construction, because the gate and the user's mute are separate flags.
 *
 * The release is guaranteed: every path that can end a press ends it here: key up, pointer up or cancel anywhere in
 * the document, window blur, page hidden, a modal dialog appearing, switching PTT off, `releaseAll()` and `dispose()`.
 */
import { hasOpenModal, PTT_ACTION, PTT_DEF, type ShortcutDef, type ShortcutHandler } from './shortcuts';

export type PushToTalkSource = 'key' | 'pointer';

export interface PushToTalkOptions {
  /** Opens (`true`) or closes (`false`) the microphone gate. Must be idempotent. */
  press(down: boolean): void;
  /** Short feedback sound on activation. Failures are the callee's business. */
  blip?(): void;
  /** Pointer hold needed before it counts as push-to-talk (a shorter press is a normal click). Default 350 ms. */
  longPressMs?: number;
  /** Called whenever the gate is closed by `releaseAll`, blur, hidden page, modal or disposal (not by a normal key/pointer release). */
  onRelease?(): void;
  doc?: Document;
  win?: Window;
}

export interface PushToTalkPointer {
  button: number;
  pointerId: number;
}

export interface PushToTalk {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** The microphone gate is open. */
  isHeld(): boolean;
  /** Handler for the `ptt` action of the shortcut registry. */
  keyHandler: ShortcutHandler;
  /** Registry entry for the space bar (`when` = PTT enabled). */
  def: ShortcutDef;
  /** `pointerdown` on the microphone button. */
  pointerDown(event: PushToTalkPointer): void;
  /** True once after a long press: the `click` that follows the release must be ignored (it would toggle the mute). */
  consumeClick(): boolean;
  /** The context menu a long touch opens must not appear while a long press is pending or active. */
  suppressContextMenu(): boolean;
  /** Closes the gate whatever the source. */
  releaseAll(): void;
  dispose(): void;
}

export function createPushToTalk(options: PushToTalkOptions): PushToTalk {
  const doc = options.doc ?? document;
  const win = options.win ?? doc.defaultView ?? window;
  const longPressMs = options.longPressMs ?? 350;
  const sources = new Set<PushToTalkSource>();
  let enabled = false;
  let disposed = false;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let activePointer: number | null = null;
  let swallowClick = false;
  let observer: MutationObserver | null = null;
  let swallowTimer: ReturnType<typeof setTimeout> | null = null;

  const stopObserver = (): void => {
    observer?.disconnect();
    observer = null;
  };

  const clearPending = (): void => {
    if (pending !== null) {
      clearTimeout(pending);
      pending = null;
    }
  };

  const begin = (source: PushToTalkSource): boolean => {
    if (disposed || !enabled) return false;
    if (sources.size === 0) {
      sources.add(source);
      options.press(true);
      try {
        options.blip?.();
      } catch {
        // feedback only
      }
      if (typeof MutationObserver !== 'undefined') {
        // a dialog opening under a held key traps the focus and swallows the keyup: close the gate at once
        observer = new MutationObserver(() => {
          if (hasOpenModal(doc)) release();
        });
        observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal'] });
      }
      return true;
    }
    sources.add(source);
    return true;
  };

  const end = (source: PushToTalkSource): void => {
    if (!sources.delete(source)) return;
    if (sources.size === 0) {
      stopObserver();
      options.press(false);
    }
  };

  function release(): void {
    clearPending();
    activePointer = null;
    const wasHeld = sources.size > 0;
    sources.clear();
    stopObserver();
    if (wasHeld) {
      options.press(false);
      options.onRelease?.();
    }
  }

  const onPointerEnd = (event: PointerEvent): void => {
    if (activePointer === null || event.pointerId !== activePointer) return;
    clearPending();
    activePointer = null;
    end('pointer');
    if (swallowClick) {
      // the click of this release is dispatched in the same task; if it never comes, do not swallow a later one
      swallowTimer = setTimeout(() => {
        swallowTimer = null;
        swallowClick = false;
      }, 0);
    }
  };
  const onBlur = (): void => {
    release();
  };
  const onVisibility = (): void => {
    if (doc.visibilityState === 'hidden') release();
  };

  // capture: a pointer released over another element, or whose target was removed, still ends the press
  doc.addEventListener('pointerup', onPointerEnd, true);
  doc.addEventListener('pointercancel', onPointerEnd, true);
  win.addEventListener('blur', onBlur);
  doc.addEventListener('visibilitychange', onVisibility);

  return {
    setEnabled(next) {
      enabled = next;
      if (!next) release();
    },
    isEnabled: () => enabled,
    isHeld: () => sources.size > 0,
    keyHandler: (phase) => {
      if (phase === 'down') begin('key');
      else end('key');
    },
    def: { ...PTT_DEF, action: PTT_ACTION, when: () => enabled && !disposed },
    pointerDown(event) {
      if (disposed || !enabled || event.button !== 0) return;
      clearPending();
      swallowClick = false;
      activePointer = event.pointerId;
      pending = setTimeout(() => {
        pending = null;
        if (begin('pointer')) swallowClick = true;
        else activePointer = null;
      }, longPressMs);
    },
    consumeClick() {
      const swallow = swallowClick;
      swallowClick = false;
      return swallow;
    },
    suppressContextMenu: () => pending !== null || sources.has('pointer'),
    releaseAll: release,
    dispose() {
      if (disposed) return;
      release();
      if (swallowTimer !== null) clearTimeout(swallowTimer);
      swallowTimer = null;
      disposed = true;
      doc.removeEventListener('pointerup', onPointerEnd, true);
      doc.removeEventListener('pointercancel', onPointerEnd, true);
      win.removeEventListener('blur', onBlur);
      doc.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
