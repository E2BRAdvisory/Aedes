/**
 * Audio output selection through `HTMLMediaElement.setSinkId` (feature-detected). Chromium requires user
 * activation for some devices, so when `userActivation` says "inactive" the change is deferred to the next
 * gesture; unsupported browsers (Safari, Firefox without the flag) report `unsupported` and keep the default output.
 */
import type { UserActivationLike } from './types';
import { UNLOCK_GESTURES, type UnlockTarget } from './audioUnlock';

export interface SinkElement {
  setSinkId?: (id: string) => Promise<void>;
}

export function isSinkIdSupported(el: SinkElement): boolean {
  return typeof el.setSinkId === 'function';
}

export type SinkResult = 'applied' | 'deferred' | 'unsupported' | 'denied' | 'not-found' | 'failed' | 'disposed';

export interface SinkControllerOptions {
  target: UnlockTarget;
  userActivation?: UserActivationLike | undefined;
}

export class SinkController {
  private readonly elements = new Set<SinkElement>();
  private id = '';
  private pending: { id: string; resolve: (r: SinkResult) => void } | null = null;
  private disposed = false;
  private readonly onGesture = (): void => {
    const p = this.pending;
    if (p === null) return;
    this.stopWaiting();
    void this.applyNow(p.id).then(p.resolve);
  };

  /** `opts.target` is required: the real document, so that a deferred change can wait for a gesture. */
  constructor(private readonly opts: SinkControllerOptions) {}

  /** The elements that play remote audio; the current sink is applied to each added one. */
  add(el: SinkElement): void {
    if (this.disposed) return;
    this.elements.add(el);
    if (this.id !== '' && this.pending === null) void this.applyTo(el, this.id);
  }

  remove(el: SinkElement): void {
    this.elements.delete(el);
  }

  /** `''` = system default. A newer call supersedes a deferred one (the older resolves `deferred`). */
  async set(id: string): Promise<SinkResult> {
    if (this.disposed) return 'disposed';
    this.id = id;
    this.settlePending('deferred');
    if (![...this.elements].some(isSinkIdSupported) && this.elements.size > 0) return 'unsupported';
    if (this.opts.userActivation !== undefined && !this.opts.userActivation.isActive && id !== '') {
      return new Promise<SinkResult>((resolve) => {
        this.pending = { id, resolve };
        for (const g of UNLOCK_GESTURES) this.opts.target.addEventListener(g, this.onGesture, true);
      });
    }
    return this.applyNow(id);
  }

  private async applyNow(id: string): Promise<SinkResult> {
    let result: SinkResult = this.elements.size === 0 ? 'applied' : 'unsupported';
    for (const el of this.elements) {
      const r = await this.applyTo(el, id);
      if (r === 'unsupported') continue;
      if (r !== 'applied') return r;
      result = 'applied';
    }
    return result;
  }

  private async applyTo(el: SinkElement, id: string): Promise<SinkResult> {
    if (el.setSinkId === undefined) return 'unsupported';
    try {
      await el.setSinkId(id);
      return 'applied';
    } catch (e) {
      const name = typeof e === 'object' && e !== null && 'name' in e ? String((e).name) : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
      if (name === 'NotFoundError') return 'not-found';
      return 'failed';
    }
  }

  private stopWaiting(): void {
    for (const g of UNLOCK_GESTURES) this.opts.target.removeEventListener(g, this.onGesture, true);
    this.pending = null;
  }

  private settlePending(r: SinkResult): void {
    const p = this.pending;
    if (p === null) return;
    this.stopWaiting();
    p.resolve(r);
  }

  /** A deferred request still waiting resolves `disposed` (never applied). */
  dispose(): void {
    this.disposed = true;
    this.settlePending('disposed');
    this.elements.clear();
  }
}
