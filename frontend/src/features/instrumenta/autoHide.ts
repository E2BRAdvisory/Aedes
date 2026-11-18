/**
 * Idle timer of the auto-hiding dock (plain TypeScript). The clock is injectable: tests drive `schedule`/`cancel`.
 * `poke()` shows the dock and restarts the countdown; when it elapses the dock hides unless `canHide()` says no (a
 * menu is open, the focus is inside, the pointer is over it): then the countdown restarts, so it never hides under the user.
 */
export const DOCK_AUTO_HIDE_MS = 4000;

export interface AutoHideOptions {
  delayMs?: number;
  /** Return false while something keeps the dock needed. */
  canHide: () => boolean;
  onChange: (hidden: boolean) => void;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface AutoHide {
  /** Activity: show now and (when enabled) restart the countdown. */
  poke(): void;
  /** `false` (buttons kept visible) shows the dock and stops the timer. */
  setEnabled(enabled: boolean): void;
  isHidden(): boolean;
  dispose(): void;
}

export function createAutoHide(options: AutoHideOptions): AutoHide {
  const delay = options.delayMs ?? DOCK_AUTO_HIDE_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const cancel =
    options.cancel ??
    ((handle: unknown): void => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  let enabled = true;
  let hidden = false;
  let disposed = false;
  let handle: unknown = null;

  const set = (next: boolean): void => {
    if (hidden === next) return;
    hidden = next;
    options.onChange(next);
  };
  const stop = (): void => {
    if (handle !== null) cancel(handle);
    handle = null;
  };
  const arm = (): void => {
    stop();
    if (disposed || !enabled) return;
    handle = schedule(() => {
      handle = null;
      if (options.canHide()) set(true);
      else arm();
    }, delay);
  };

  return {
    poke() {
      if (disposed) return;
      set(false);
      arm();
    },
    setEnabled(next) {
      enabled = next;
      if (!next) {
        stop();
        set(false);
      } else arm();
    },
    isHidden: () => hidden,
    dispose() {
      disposed = true;
      stop();
    },
  };
}
