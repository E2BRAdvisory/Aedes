/**
 * Where the 1 s chunks of a recording go. Two sinks:
 *  - `FileSystemSink`: File System Access API, the chunks are written to the chosen file as they arrive (nothing but
 *    the current chunk is held in memory), and the WebM duration slot reserved in the first chunk is filled in at the end;
 *  - `BlobSink`: the chunks are kept as `Blob` parts (the browser may keep them on disk) and, at the end, assembled,
 *    patched with `fixWebmDuration` and handed to a download.
 * `openRecordingSink` picks the first when the browser has `showSaveFilePicker` and the user accepts it.
 */
import { encodeWebmDuration, fixWebmDuration, prepareWebmDuration, type WebmDurationSlot } from './fixWebmDuration';
import { isWebmMime, recordingExtension } from './mime';

export type SaveMode = 'disk' | 'download';

export interface SaveResult {
  mode: SaveMode;
  fileName: string;
  bytes: number;
  /** The WebM header now carries the duration (always false for MP4, which does not need it). */
  durationFixed: boolean;
}

export interface RecordingSink {
  readonly mode: SaveMode;
  /** Chunks are written one at a time, in order (the recorder serialises the calls). */
  write(chunk: Blob): Promise<void>;
  /** Completes the file. After a failed `write` it still commits what was written, when it can. */
  finish(durationMs: number): Promise<SaveResult>;
  /** Drops everything; never throws. */
  abort(): Promise<void>;
}

/** The slice of `FileSystemWritableFileStream` used here. */
export interface WritableLike {
  write(data: Blob | Uint8Array | { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
export interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
}
export type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileHandleLike>;

/** Disk full, storage quota or memory exhausted (`QuotaExceededError`, legacy code 22, or a message that says so). */
export function isQuotaError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === 'QuotaExceededError' || e.code === 22) return true;
  return typeof e.message === 'string' && /quota|no space|disk full|not enough space/i.test(e.message);
}

export class FileSystemSink implements RecordingSink {
  readonly mode = 'disk';
  private first = true;
  private slot: WebmDurationSlot | null = null;
  private bytes = 0;

  constructor(
    private readonly writable: WritableLike,
    private readonly fileName: string,
    private readonly webm: boolean,
  ) {}

  async write(chunk: Blob): Promise<void> {
    if (this.first) {
      this.first = false;
      if (this.webm) {
        // Only the first chunk is read: it starts the file and holds the headers. The slot offset is a file offset.
        const head = new Uint8Array(await chunk.arrayBuffer());
        const slot = prepareWebmDuration(head);
        if (slot !== null) {
          await this.writable.write(slot.bytes);
          this.slot = slot;
          this.bytes += slot.bytes.length;
          return;
        }
      }
    }
    await this.writable.write(chunk);
    this.bytes += chunk.size;
  }

  async finish(durationMs: number): Promise<SaveResult> {
    let fixed = false;
    if (this.slot !== null) {
      try {
        await this.writable.write({ type: 'write', position: this.slot.offset, data: encodeWebmDuration(this.slot, durationMs) });
        fixed = true;
      } catch {
        // the file is complete without a duration: still worth committing
      }
    }
    await this.writable.close();
    return { mode: 'disk', fileName: this.fileName, bytes: this.bytes, durationFixed: fixed };
  }

  async abort(): Promise<void> {
    try {
      await this.writable.abort();
    } catch {
      /* already closed or aborted */
    }
  }
}

export class BlobSink implements RecordingSink {
  readonly mode = 'download';
  private parts: Blob[] = [];
  private bytes = 0;

  constructor(
    private readonly mime: string,
    private readonly fileName: string,
    private readonly download: (blob: Blob, fileName: string) => void,
  ) {}

  write(chunk: Blob): Promise<void> {
    this.parts.push(chunk);
    this.bytes += chunk.size;
    return Promise.resolve();
  }

  async finish(durationMs: number): Promise<SaveResult> {
    const parts = this.parts;
    this.parts = [];
    let blob = new Blob(parts, { type: this.mime });
    let fixed = false;
    if (isWebmMime(this.mime)) {
      const patched = await fixWebmDuration(blob, durationMs);
      fixed = patched !== blob;
      blob = patched;
    }
    this.download(blob, this.fileName);
    return { mode: 'download', fileName: this.fileName, bytes: this.bytes, durationFixed: fixed };
  }

  abort(): Promise<void> {
    this.parts = [];
    return Promise.resolve();
  }
}

export interface SinkEnv {
  /** `window.showSaveFilePicker` when the browser has it. */
  showSaveFilePicker?: SavePicker | undefined;
  download(blob: Blob, fileName: string): void;
}

export interface SinkRequest {
  mime: string;
  fileName: string;
}

/**
 * Opens the sink of a recording. With a save picker the user chooses the file first (it must run inside a user
 * activation; if the browser refuses, for instance because the screen picker already consumed it, or in a cross-origin
 * frame, the recording falls back to the download sink). Closing the picker returns `'cancelled'`: nothing is recorded.
 */
export async function openRecordingSink(env: SinkEnv, request: SinkRequest): Promise<RecordingSink | 'cancelled'> {
  const { mime, fileName } = request;
  const picker = env.showSaveFilePicker;
  if (picker !== undefined) {
    try {
      const base = mime.split(';')[0] ?? 'video/webm';
      const handle = await picker({
        suggestedName: fileName,
        types: [{ description: 'Video', accept: { [base]: [`.${recordingExtension(mime)}`] } }],
      });
      const writable = await handle.createWritable();
      return new FileSystemSink(writable, fileName, isWebmMime(mime));
    } catch (e: unknown) {
      if (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError') return 'cancelled';
      // not allowed here: keep the recording, save it as a download
    }
  }
  return new BlobSink(mime, fileName, (blob, name) => {
    env.download(blob, name);
  });
}
