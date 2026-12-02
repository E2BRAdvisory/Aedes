import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Browser, BrowserContext, Page } from '@playwright/test';

/** A file of `size` bytes on disk with a fixed, incompressible content, and its SHA-256 (the reference the receiver is compared to). */
export interface TestFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * Writes `name` under `dir`. Playwright refuses buffers over 50 MB in `setInputFiles`, and the point of the transfer test is a
 * file the page reads from DISK a chunk at a time, so the file is a real file and the page gets its path.
 */
export function makeTestFile(dir: string, name: string, size: number): TestFile {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const unit = randomBytes(1 << 20); // 1 MiB of noise, repeated with a different 8-byte counter on every block so that no two blocks are equal
  const out = Buffer.alloc(size);
  for (let off = 0, n = 0; off < size; off += unit.length, n++) {
    unit.copy(out, off, 0, Math.min(unit.length, size - off));
    if (size - off >= 8) out.writeBigUInt64LE(BigInt(n), off);
  }
  writeFileSync(file, out);
  return { path: file, name, size, sha256: createHash('sha256').update(out).digest('hex') };
}

/** SHA-256 of a file on disk, streamed. */
export async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Resident memory (bytes) of one process; `null` when it cannot be read (process gone, no `ps`). */
function rssOf(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
    const m = /^VmRSS:\s+(\d+) kB/m.exec(status);
    if (m?.[1] !== undefined) return Number(m[1]) * 1024;
  } catch {
    /* not Linux, or gone */
  }
  try {
    const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Samples the resident memory of every renderer process of the browser (one per participant: each context is its own site
 * instance) while a transfer runs. A page that read a whole file into memory, or kept every received chunk, shows up as growth
 * of its renderer by the size of the file; the engine's own budget (a few chunks in flight, 16 MiB parts compacted into Blobs
 * that the browser backs by disk) does not.
 */
export class RendererMemory {
  private timer: ReturnType<typeof setInterval> | null = null;
  private baseline = 0;
  private peak = 0;

  private constructor(private readonly pids: () => Promise<number[]>) {}

  static async attach(browser: Browser): Promise<RendererMemory> {
    const cdp = await browser.newBrowserCDPSession();
    const pids = async (): Promise<number[]> => {
      const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
      return processInfo.filter((p) => p.type === 'renderer').map((p) => p.id);
    };
    return new RendererMemory(pids);
  }

  private async total(): Promise<number> {
    let sum = 0;
    for (const pid of await this.pids()) sum += rssOf(pid) ?? 0;
    return sum;
  }

  /** Reads the baseline and starts sampling every 100 ms. */
  async start(): Promise<void> {
    this.baseline = await this.total();
    this.peak = this.baseline;
    this.timer = setInterval(() => {
      void this.total().then((n) => {
        if (n > this.peak) this.peak = n;
      });
    }, 100);
  }

  /** Stops the sampling; resolves with the growth of the peak over the baseline, in bytes. */
  async stop(): Promise<{ baseline: number; peak: number; growth: number }> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const last = await this.total();
    if (last > this.peak) this.peak = last;
    return { baseline: this.baseline, peak: this.peak, growth: this.peak - this.baseline };
  }
}

/** What the page did with Blobs and Files since it loaded (see `installBlobSpy`). */
export interface BlobUse {
  /** Largest Blob read in ONE call of `arrayBuffer()`, `text()`, `bytes()` or a FileReader read, in bytes. */
  maxRead: number;
  /** Bytes read through those calls in total. */
  totalRead: number;
  /** Largest amount of ArrayBuffer / typed-array bytes handed to ONE `new Blob(parts)`. */
  maxBlobFromMemory: number;
}

declare global {
  interface Window {
    __aedesBlobUse?: BlobUse;
    __aedesAcks?: number[];
  }
}

/** `Date.now()` of every `file.ack` the page wrote to a DataChannel since it loaded (needs `installBlobSpy`). */
export function ackTimesOf(page: Page): Promise<number[]> {
  return page.evaluate(() => [...(window.__aedesAcks ?? [])]);
}

/**
 * Records, in every page of the context, how the page reads and builds Blobs: the size of each read of a Blob (the sender must
 * read a file a chunk at a time) and the size of the in-memory parts that go into a Blob (the receiver compacts every 16 MiB).
 * Read-only: it changes no behaviour. Install before the first navigation.
 */
export async function installBlobSpy(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const use = { maxRead: 0, totalRead: 0, maxBlobFromMemory: 0 };
    window.__aedesBlobUse = use;
    const note = (size: number): void => {
      if (size > use.maxRead) use.maxRead = size;
      use.totalRead += size;
    };
    for (const method of ['arrayBuffer', 'text', 'bytes'] as const) {
      const proto = Blob.prototype as unknown as Record<string, (this: Blob) => Promise<unknown>>;
      const original = proto[method];
      if (typeof original !== 'function') continue;
      proto[method] = function (this: Blob) {
        note(this.size);
        return original.call(this);
      };
    }
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the right `this` below
    const readAsArrayBuffer = FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer = function (this: FileReader, blob: Blob): void {
      note(blob.size);
      readAsArrayBuffer.call(this, blob);
    };
    // the receiver's completion ack (`file.ack`) is a JSON control frame on a DataChannel: note when each one is written
    const acks: number[] = [];
    window.__aedesAcks = acks;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the right `this` below
    const nativeSend = RTCDataChannel.prototype.send;
    const patched = function (this: RTCDataChannel, ...args: unknown[]): void {
      const [data] = args;
      if (typeof data === 'string' && data.includes('"t":"file.ack"')) acks.push(Date.now());
      Reflect.apply(nativeSend, this, args) as undefined;
    };
    RTCDataChannel.prototype.send = patched;
    const NativeBlob = Blob;
    window.Blob = new Proxy(NativeBlob, {
      construct(target, args: [BlobPart[]?, BlobPropertyBag?]) {
        let memory = 0;
        for (const part of args[0] ?? []) {
          if (part instanceof ArrayBuffer) memory += part.byteLength;
          else if (ArrayBuffer.isView(part)) memory += part.byteLength;
        }
        if (memory > use.maxBlobFromMemory) use.maxBlobFromMemory = memory;
        return Reflect.construct<[BlobPart[]?, BlobPropertyBag?], Blob>(target, args);
      },
    });
  });
}

export function blobUseOf(page: Page): Promise<BlobUse> {
  return page.evaluate(() => ({ ...(window.__aedesBlobUse ?? { maxRead: -1, totalRead: -1, maxBlobFromMemory: -1 }) }));
}

/** One status change of a transfer row, as the page drew it. */
export interface StatusChange {
  readonly name: string;
  readonly status: string;
  /** `Date.now()` of the page (both pages of a test share the clock of the host). */
  readonly at: number;
}

declare global {
  interface Window {
    __aedesFileStatuses?: StatusChange[];
  }
}

/**
 * Records every status a transfer row of the Files tab goes through (`data-status` of `li.ae-file`, which carries the file name in
 * its text), with the time. Call it once the Files tab is open and before the offer is sent. It is how a test tells "Delivered"
 * after the receiver's confirmation from "Delivered" at the moment the last byte left.
 */
export async function trackFileStatuses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const log: StatusChange[] = [];
    window.__aedesFileStatuses = log;
    const seen = new WeakMap<Element, string>();
    const note = (li: Element): void => {
      const status = li.getAttribute('data-status') ?? '';
      if (seen.get(li) === status) return;
      seen.set(li, status);
      const name = li.querySelector('.ae-file__name')?.textContent ?? '';
      log.push({ name, status, at: Date.now() });
    };
    const scan = (): void => {
      for (const li of document.querySelectorAll('li.ae-file')) note(li);
    };
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-status'] });
    scan();
  });
}

export function fileStatusesOf(page: Page, name: string): Promise<StatusChange[]> {
  return page.evaluate((n) => (window.__aedesFileStatuses ?? []).filter((c) => c.name === n), name);
}
