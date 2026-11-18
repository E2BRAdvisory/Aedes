/** Bounded per-peer sample history of the network panel (plain TypeScript, no React). */
export const HISTORY_WINDOW = 60;

export interface Sample {
  inKbps: number | null;
  outKbps: number | null;
  rttMs: number | null;
  lossPct: number | null;
  jitterMs: number | null;
}

export type SampleKey = keyof Sample;

/** Fixed-capacity circular buffer: the oldest sample is overwritten, memory never grows. */
export class SampleRing {
  private readonly items: (Sample | undefined)[];
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number = HISTORY_WINDOW) {
    this.items = new Array<Sample | undefined>(Math.max(1, Math.floor(capacity)));
  }

  push(sample: Sample): void {
    this.items[(this.head + this.count) % this.items.length] = sample;
    if (this.count < this.items.length) this.count++;
    else this.head = (this.head + 1) % this.items.length;
  }

  get size(): number {
    return this.count;
  }

  /** Oldest first. */
  toArray(): Sample[] {
    const out: Sample[] = [];
    for (let i = 0; i < this.count; i++) {
      const s = this.items[(this.head + i) % this.items.length];
      if (s !== undefined) out.push(s);
    }
    return out;
  }
}

export interface Summary {
  min: number;
  avg: number;
  max: number;
}

/** Min/avg/max over the known values; `null` when there is none. */
export function summarize(values: readonly (number | null)[]): Summary | null {
  let n = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v === null || !Number.isFinite(v)) continue;
    n++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return n === 0 ? null : { min, avg: sum / n, max };
}

export interface HistoryInput {
  peerId: string;
  /** Identity of the last full sample of the peer (a new object = a new sample). */
  stats: object | undefined;
  sample: Sample | null;
}

/**
 * Samples per peer, observable (`useSyncExternalStore`). A peer that is no longer listed is dropped, `clear()` empties
 * everything (panel closed). A sample is recorded only when the `stats` identity changed since the previous ingest.
 */
export class PeerHistory {
  private readonly rings = new Map<string, { ring: SampleRing; last: object | undefined; sample: Sample | null; fresh: boolean }>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getVersion = (): number => this.version;

  ingest(inputs: readonly HistoryInput[]): void {
    let changed = false;
    const alive = new Set<string>();
    for (const input of inputs) {
      alive.add(input.peerId);
      let entry = this.rings.get(input.peerId);
      if (entry === undefined) {
        entry = { ring: new SampleRing(), last: undefined, sample: null, fresh: false };
        this.rings.set(input.peerId, entry);
        changed = true;
      }
      if (input.stats !== undefined && input.sample !== null && input.stats !== entry.last) {
        entry.last = input.stats;
        entry.sample = input.sample;
        entry.fresh = true;
        entry.ring.push(input.sample);
        changed = true;
      }
    }
    for (const id of [...this.rings.keys()]) {
      if (!alive.has(id)) {
        this.rings.delete(id);
        changed = true;
      }
    }
    if (changed) this.bump();
  }

  /**
   * One time step: a peer whose sample did not change in this step (the store drops identical samples) repeats its last
   * known one, so that the x axis is time and flat stretches keep their length. A peer with no sample yet stays empty.
   */
  tick(): void {
    let changed = false;
    for (const entry of this.rings.values()) {
      if (entry.sample === null) continue;
      if (entry.fresh) entry.fresh = false;
      else {
        entry.ring.push(entry.sample);
        changed = true;
      }
    }
    if (changed) this.bump();
  }

  samples(peerId: string): Sample[] {
    return this.rings.get(peerId)?.ring.toArray() ?? [];
  }

  clear(): void {
    if (this.rings.size === 0) return;
    this.rings.clear();
    this.bump();
  }

  get peerCount(): number {
    return this.rings.size;
  }

  private bump(): void {
    this.version++;
    for (const l of [...this.listeners]) l();
  }
}
