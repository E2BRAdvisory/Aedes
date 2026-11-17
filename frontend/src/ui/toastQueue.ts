/**
 * Toast queue: plain TypeScript, no React, so that any layer can push a notification (the stores' bindings, a
 * service) and `<ToastViewport>` renders it. Visible toasts are capped (`maxVisible`); the rest wait in FIFO order and
 * appear as slots free up. Auto-dismiss timers are paused while the pointer or keyboard focus is on a toast
 * (WCAG 2.2.1 "timing adjustable") and resume with the remaining time.
 */

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastOptions {
  /** Stable id: pushing the same id again updates that toast in place and restarts its timer (no duplicates). */
  id?: string;
  kind?: ToastKind;
  title?: string;
  /** Plain text (rendered as text, never as HTML). Already translated by the caller. */
  message: string;
  /** Milliseconds before auto-dismiss; `0` keeps the toast until dismissed. Default depends on `kind`. */
  duration?: number;
  /** Optional single action (e.g. "Undo", "Retry"): the label is translated by the caller. */
  actionLabel?: string;
  onAction?: () => void;
}

export interface Toast {
  readonly id: string;
  readonly kind: ToastKind;
  readonly title?: string;
  readonly message: string;
  readonly duration: number;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}

export interface ToastQueue {
  /** Adds (or updates) a toast; returns its id. */
  push(options: ToastOptions): string;
  dismiss(id: string): void;
  /** Drops every visible and pending toast. */
  clear(): void;
  /** Suspends the auto-dismiss timer of a visible toast (hover / focus). */
  pause(id: string): void;
  resume(id: string): void;
  subscribe: (listener: () => void) => () => void;
  /** Visible toasts, oldest first. The array identity changes only when the content changes. */
  getSnapshot: () => readonly Toast[];
  /** Toasts waiting for a free slot. */
  getPendingCount(): number;
}

export const DEFAULT_DURATION_MS: Record<ToastKind, number> = { info: 4000, success: 4000, warning: 6000, error: 8000 };

export interface ToastQueueOptions {
  /** Default 4. */
  maxVisible?: number;
}

interface TimerState {
  handle: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remaining: number;
}

export function createToastQueue({ maxVisible = 4 }: ToastQueueOptions = {}): ToastQueue {
  let visible: readonly Toast[] = [];
  let pending: Toast[] = [];
  const timers = new Map<string, TimerState>();
  const listeners = new Set<() => void>();
  let counter = 0;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  const stopTimer = (id: string) => {
    const state = timers.get(id);
    if (state?.handle !== null && state?.handle !== undefined) clearTimeout(state.handle);
    timers.delete(id);
  };

  const startTimer = (toast: Toast, remaining: number) => {
    if (toast.duration === 0) return;
    const state: TimerState = { handle: null, startedAt: Date.now(), remaining };
    state.handle = setTimeout(() => {
      dismiss(toast.id);
    }, remaining);
    timers.set(toast.id, state);
  };

  const fill = () => {
    while (visible.length < maxVisible) {
      const next = pending.shift();
      if (next === undefined) break;
      visible = [...visible, next];
      startTimer(next, next.duration);
    }
  };

  function dismiss(id: string): void {
    const wasVisible = visible.some((toast) => toast.id === id);
    const wasPending = pending.some((toast) => toast.id === id);
    if (!wasVisible && !wasPending) return;
    stopTimer(id);
    visible = visible.filter((toast) => toast.id !== id);
    pending = pending.filter((toast) => toast.id !== id);
    fill();
    emit();
  }

  return {
    push(options) {
      counter += 1;
      const id = options.id ?? `toast-${counter}`;
      const kind = options.kind ?? 'info';
      const toast: Toast = {
        id,
        kind,
        message: options.message,
        duration: options.duration ?? DEFAULT_DURATION_MS[kind],
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.actionLabel === undefined ? {} : { actionLabel: options.actionLabel }),
        ...(options.onAction === undefined ? {} : { onAction: options.onAction }),
      };
      const visibleIndex = visible.findIndex((existing) => existing.id === id);
      const pendingIndex = pending.findIndex((existing) => existing.id === id);
      if (visibleIndex >= 0) {
        stopTimer(id);
        visible = visible.map((existing, index) => (index === visibleIndex ? toast : existing));
        startTimer(toast, toast.duration);
      } else if (pendingIndex >= 0) {
        pending[pendingIndex] = toast;
      } else {
        pending.push(toast);
        fill();
      }
      emit();
      return id;
    },
    dismiss,
    clear() {
      if (visible.length === 0 && pending.length === 0) return;
      for (const id of [...timers.keys()]) stopTimer(id);
      visible = [];
      pending = [];
      emit();
    },
    pause(id) {
      const state = timers.get(id);
      if (state?.handle === null || state === undefined) return;
      clearTimeout(state.handle);
      state.handle = null;
      state.remaining = Math.max(0, state.remaining - (Date.now() - state.startedAt));
    },
    resume(id) {
      const state = timers.get(id);
      const toast = visible.find((candidate) => candidate.id === id);
      if (state === undefined || state.handle !== null || toast === undefined) return;
      startTimer(toast, state.remaining);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => visible,
    getPendingCount: () => pending.length,
  };
}

/** Application-wide queue: the one `<ToastViewport>` renders by default. */
export const toastQueue: ToastQueue = createToastQueue();
