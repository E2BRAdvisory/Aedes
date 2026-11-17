/**
 * Autoplay policy (01 section 5.10): media elements whose `play()` was rejected and AudioContexts that are not
 * running are "blocked". While anything is blocked, capture-phase gesture listeners (click, touchend, pointerup,
 * keydown) and `visibilitychange` try to resume them; the listeners are removed again once nothing is blocked
 * and by `dispose()`. `onBlockedChange` drives the "tap to enable audio" prompt.
 */
export const UNLOCK_GESTURES = ['click', 'touchend', 'pointerup', 'keydown'] as const;

export interface UnlockTarget {
  addEventListener(type: string, listener: () => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: () => void, options?: boolean | EventListenerOptions): void;
}
interface PlayableLike {
  play(): Promise<void> | undefined;
}

export interface AudioUnlockOptions {
  /** Gesture target, normally `document`. */
  target: UnlockTarget;
  /** Target of `visibilitychange`, normally `document`; reports `hidden` through `isHidden`. */
  isHidden?: () => boolean;
  onBlockedChange?: (blocked: boolean) => void;
}

export class AudioUnlock {
  private readonly elements = new Set<PlayableLike>();
  private readonly contexts = new Set<AudioContext>();
  private listening = false;
  private lastBlocked = false;
  private disposed = false;
  private readonly onGesture = (): void => {
    void this.unlock();
  };
  private readonly onVisibility = (): void => {
    if (this.opts.isHidden?.() === true) return;
    void this.unlock();
  };

  constructor(private readonly opts: AudioUnlockOptions) {}

  get blocked(): boolean {
    return this.elements.size > 0 || this.contexts.size > 0;
  }

  /** Try to play `el`; a rejected promise marks it blocked until a gesture. Never rejects. */
  async play(el: PlayableLike): Promise<boolean> {
    if (this.disposed) return false;
    try {
      await el.play();
      this.elements.delete(el);
    } catch {
      this.elements.add(el);
    }
    this.sync();
    return !this.elements.has(el);
  }

  /** Track a context: blocked while its state is not `running`. */
  watchContext(ctx: AudioContext): void {
    if (this.disposed) return;
    if (ctx.state === 'running') this.contexts.delete(ctx);
    else this.contexts.add(ctx);
    this.sync();
  }

  /** Forget an element (removed from the DOM) or a context (closed). */
  forget(item: PlayableLike | AudioContext): void {
    this.elements.delete(item as PlayableLike);
    this.contexts.delete(item as AudioContext);
    this.sync();
  }

  /** Resume everything blocked; also callable directly from a user gesture handler. */
  async unlock(): Promise<void> {
    if (this.disposed) return;
    for (const ctx of [...this.contexts]) {
      try {
        if (ctx.state === 'closed') this.contexts.delete(ctx);
        else {
          await ctx.resume();
          if (ctx.state === 'running') this.contexts.delete(ctx);
        }
      } catch {
        /* still blocked */
      }
    }
    for (const el of [...this.elements]) {
      try {
        await el.play();
        this.elements.delete(el);
      } catch {
        /* still blocked */
      }
    }
    this.sync();
  }

  private sync(): void {
    if (this.disposed) return;
    const blocked = this.blocked;
    if (blocked && !this.listening) this.listen();
    else if (!blocked && this.listening) this.unlisten();
    if (blocked !== this.lastBlocked) {
      this.lastBlocked = blocked;
      this.opts.onBlockedChange?.(blocked);
    }
  }

  private listen(): void {
    this.listening = true;
    for (const g of UNLOCK_GESTURES) this.opts.target.addEventListener(g, this.onGesture, true);
    this.opts.target.addEventListener('visibilitychange', this.onVisibility, true);
  }

  private unlisten(): void {
    this.listening = false;
    for (const g of UNLOCK_GESTURES) this.opts.target.removeEventListener(g, this.onGesture, true);
    this.opts.target.removeEventListener('visibilitychange', this.onVisibility, true);
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.listening) this.unlisten();
    this.disposed = true;
    this.elements.clear();
    this.contexts.clear();
  }
}
