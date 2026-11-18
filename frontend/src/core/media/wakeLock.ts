/**
 * Screen wake lock. Wanted when the user asks for it (manual) or the app asks on mobile audio-only calls (auto). The
 * browser releases the sentinel when the page is hidden: it is dropped there and re-acquired on `visibilitychange` ->
 * visible while still wanted. The listener exists only while the lock is wanted. Idempotent; a missing API or a
 * rejected request (`NotAllowedError`, low battery) is reported through `getState()`, never thrown.
 */
export type WakeLockState = 'off' | 'active' | 'pending' | 'unsupported' | 'denied';

interface SentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
  removeEventListener(type: 'release', listener: () => void): void;
}
interface WakeLockNav {
  wakeLock?: { request(type: 'screen'): Promise<SentinelLike> };
}
interface DocLike {
  visibilityState: string;
  addEventListener(type: 'visibilitychange', l: () => void): void;
  removeEventListener(type: 'visibilitychange', l: () => void): void;
}

export interface WakeLockOptions {
  nav?: WakeLockNav;
  doc?: DocLike;
}

export class WakeLockController {
  private readonly nav: WakeLockNav;
  private readonly doc: DocLike;
  private manual = false;
  private auto = false;
  private sentinel: SentinelLike | null = null;
  private state: WakeLockState = 'off';
  private listening = false;
  private generation = 0;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private readonly onVisibility = (): void => {
    if (this.doc.visibilityState === 'visible') void this.acquire();
    else this.drop();
  };
  private readonly onSentinelRelease = (): void => {
    this.sentinel = null;
    if (this.wanted() && this.state === 'active') this.setState('pending');
  };

  constructor(opts: WakeLockOptions = {}) {
    this.nav = opts.nav ?? (typeof navigator === 'undefined' ? {} : (navigator));
    this.doc = opts.doc ?? document;
  }

  isSupported(): boolean {
    return typeof this.nav.wakeLock?.request === 'function';
  }
  getState(): WakeLockState {
    return this.state;
  }
  isManual(): boolean {
    return this.manual;
  }
  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }
  private setState(s: WakeLockState): void {
    if (this.state === s) return;
    this.state = s;
    for (const l of [...this.listeners]) l();
  }
  private wanted(): boolean {
    return !this.disposed && (this.manual || this.auto);
  }

  /** User toggle. */
  setManual(on: boolean): Promise<void> {
    this.manual = on;
    return this.sync();
  }
  /** Policy toggle (mobile audio-only call). */
  setAuto(on: boolean): Promise<void> {
    this.auto = on;
    return this.sync();
  }

  private async sync(): Promise<void> {
    if (this.wanted()) {
      if (!this.listening) {
        this.doc.addEventListener('visibilitychange', this.onVisibility);
        this.listening = true;
      }
      await this.acquire();
    } else {
      this.stop();
    }
  }

  private async acquire(): Promise<void> {
    if (!this.wanted() || this.sentinel || this.doc.visibilityState !== 'visible') {
      if (this.wanted() && !this.sentinel && this.state !== 'unsupported') this.setState('pending');
      return;
    }
    if (!this.isSupported()) {
      this.setState('unsupported');
      return;
    }
    const lock = this.nav.wakeLock;
    if (!lock) return;
    const gen = ++this.generation;
    this.setState('pending');
    try {
      const s = await lock.request('screen');
      if (gen !== this.generation || !this.wanted()) {
        void s.release().catch(() => undefined);
        return;
      }
      s.addEventListener('release', this.onSentinelRelease);
      this.sentinel = s;
      this.setState('active');
    } catch {
      if (gen === this.generation) this.setState('denied');
    }
  }

  /** Releases the sentinel but keeps the intent (page hidden). */
  private drop(): void {
    this.generation++;
    const s = this.sentinel;
    this.sentinel = null;
    if (s) {
      s.removeEventListener('release', this.onSentinelRelease);
      void s.release().catch(() => undefined);
    }
    if (this.wanted()) this.setState('pending');
  }

  private stop(): void {
    this.drop();
    if (this.listening) {
      this.doc.removeEventListener('visibilitychange', this.onVisibility);
      this.listening = false;
    }
    this.setState('off');
  }

  /** Room exit / unmount. */
  dispose(): void {
    this.manual = false;
    this.auto = false;
    this.stop();
    this.disposed = true;
    this.listeners.clear();
  }
}
