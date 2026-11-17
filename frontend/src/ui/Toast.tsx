import { useRef, useSyncExternalStore, type KeyboardEvent } from 'react';

import './Toast.css';
import { Button } from './Button';
import { IconButton } from './IconButton';
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon, XIcon } from './icons';
import { Portal } from './internal/Portal';
import { toastQueue, type Toast as ToastData, type ToastKind, type ToastQueue } from './toastQueue';

export interface ToastViewportProps {
  /** Queue to render. Default: the application queue (`toastQueue`). */
  queue?: ToastQueue;
  /** Accessible name of the notifications region (already translated). */
  label: string;
  /** Accessible name of each toast's dismiss button (already translated). */
  dismissLabel: string;
}

const ICONS: Record<ToastKind, typeof InfoIcon> = {
  info: InfoIcon,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
  error: CircleAlertIcon,
};

/** Subscribes to a queue (default: the application one) and returns the visible toasts. */
export function useToasts(queue: ToastQueue = toastQueue): readonly ToastData[] {
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
}

/**
 * Renders the toast queue in a persistent layer (still reachable while a Dialog is open). Two live lists exist from
 * the start, so that screen readers announce what is added: `role="status"` (polite) for info and success,
 * `role="alert"` (assertive) for warnings and errors. Hover and focus pause the auto-dismiss; Escape dismisses.
 */
export function ToastViewport({ queue = toastQueue, label, dismissLabel }: ToastViewportProps) {
  const toasts = useToasts(queue);
  const calm = toasts.filter((toast) => toast.kind === 'info' || toast.kind === 'success');
  const urgent = toasts.filter((toast) => toast.kind === 'warning' || toast.kind === 'error');
  return (
    <Portal persistent>
      <section className="ae-toast-viewport" aria-label={label}>
        <div className="ae-toast-list" role="status">
          {calm.map((toast) => (
            <ToastItem key={toast.id} toast={toast} queue={queue} dismissLabel={dismissLabel} />
          ))}
        </div>
        <div className="ae-toast-list" role="alert">
          {urgent.map((toast) => (
            <ToastItem key={toast.id} toast={toast} queue={queue} dismissLabel={dismissLabel} />
          ))}
        </div>
      </section>
    </Portal>
  );
}

function ToastItem({ toast, queue, dismissLabel }: { toast: ToastData; queue: ToastQueue; dismissLabel: string }) {
  const Icon = ICONS[toast.kind];
  // The timer runs only while neither the pointer nor keyboard focus is on the toast.
  const engaged = useRef({ pointer: false, focus: false });
  const engage = (source: 'pointer' | 'focus', on: boolean) => {
    engaged.current[source] = on;
    if (engaged.current.pointer || engaged.current.focus) queue.pause(toast.id);
    else queue.resume(toast.id);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      queue.dismiss(toast.id);
    }
  };
  return (
    <div
      className={`ae-toast ae-toast--${toast.kind}`}
      data-kind={toast.kind}
      onMouseEnter={() => {
        engage('pointer', true);
      }}
      onMouseLeave={() => {
        engage('pointer', false);
      }}
      onFocus={() => {
        engage('focus', true);
      }}
      onBlur={() => {
        engage('focus', false);
      }}
      onKeyDown={onKeyDown}
    >
      <span className="ae-toast__icon">
        <Icon />
      </span>
      <div className="ae-toast__content">
        {toast.title !== undefined && <p className="ae-toast__title">{toast.title}</p>}
        <p className="ae-toast__message">{toast.message}</p>
      </div>
      <div className="ae-toast__actions">
        {toast.actionLabel !== undefined && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              toast.onAction?.();
              queue.dismiss(toast.id);
            }}
          >
            {toast.actionLabel}
          </Button>
        )}
        <IconButton
          label={dismissLabel}
          icon={<XIcon />}
          size="sm"
          onClick={() => {
            queue.dismiss(toast.id);
          }}
        />
      </div>
    </div>
  );
}
