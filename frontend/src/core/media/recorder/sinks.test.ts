import { describe, expect, it } from 'vitest';

import { applyWebmDuration, prepareWebmDuration } from './fixWebmDuration';
import { BlobSink, FileSystemSink, isQuotaError, openRecordingSink, type FileHandleLike, type SavePicker, type WritableLike } from './sinks';
import { buildWebm, parse } from './testing/webmFixture';
import { domError } from '../testing/fakes';

const MS = 61_000;

/** A writable file with a cursor, like `FileSystemWritableFileStream`: the content can be inspected afterwards. */
class FakeFile implements WritableLike {
  content = new Uint8Array(0);
  cursor = 0;
  closed = false;
  aborted = false;
  positionWrites: number[] = [];
  failPositionWrite = false;
  failClose = false;
  failWriteAt: number | null = null;
  writes = 0;
  private put(bytes: Uint8Array, at: number): void {
    const next = new Uint8Array(Math.max(this.content.length, at + bytes.length));
    next.set(this.content);
    next.set(bytes, at);
    this.content = next;
    this.cursor = at + bytes.length;
  }
  async write(data: Blob | Uint8Array | { type: 'write'; position: number; data: Uint8Array }): Promise<void> {
    this.writes++;
    if (this.failWriteAt === this.writes) throw domError('QuotaExceededError');
    if (data instanceof Blob) {
      this.put(new Uint8Array(await data.arrayBuffer()), this.cursor);
    } else if (data instanceof Uint8Array) {
      this.put(data, this.cursor);
    } else {
      if (this.failPositionWrite) throw new Error('seek failed');
      this.positionWrites.push(data.position);
      this.put(data.data, data.position);
    }
  }
  close(): Promise<void> {
    if (this.failClose) return Promise.reject(new Error('commit failed'));
    this.closed = true;
    return Promise.resolve();
  }
  abort(): Promise<void> {
    this.aborted = true;
    return Promise.resolve();
  }
}

const blobOf = (bytes: Uint8Array | number[], type = 'video/webm'): Blob => new Blob([Uint8Array.from(bytes)], { type });

describe('FileSystemSink', () => {
  it('streams the chunks and fills the duration slot of the first one at the end (no rewrite of the file)', async () => {
    const webm = buildWebm({ seekHead: true, segmentSizeKnown: true, clusterBytes: 200 });
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.webm', true);
    const first = webm.bytes.subarray(0, webm.clusterStart + 20);
    const rest = webm.bytes.subarray(webm.clusterStart + 20);
    await sink.write(blobOf(first));
    await sink.write(blobOf(rest));
    await sink.write(blobOf([1, 2, 3, 4]));
    const result = await sink.finish(MS);
    expect(result).toEqual({ mode: 'disk', fileName: 'r.webm', bytes: webm.bytes.length + 11 + 4, durationFixed: true });
    expect(file.closed).toBe(true);
    expect(file.positionWrites).toHaveLength(1);
    const parsed = parse(file.content);
    expect(parsed.durationTicks).toBe(MS);
    expect(parsed.infoChildrenTotal).toBe(parsed.infoDeclared);
    expect(parsed.segmentSize).toBe(webm.bytes.length + 11 - parsed.segmentStart); // known size grown by the slot
    // the later chunks are exactly as recorded, after the grown head
    expect(Array.from(file.content.subarray(file.content.length - 4))).toEqual([1, 2, 3, 4]);
    expect(file.content.length).toBe(webm.bytes.length + 11 + 4);
  });

  it('matches what the blob path produces for the same recording', async () => {
    const webm = buildWebm({ seekHead: true, clusterBytes: 300 });
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.webm', true);
    await sink.write(blobOf(webm.bytes));
    await sink.finish(MS);
    const slot = prepareWebmDuration(webm.bytes);
    if (slot === null) throw new Error('slot');
    applyWebmDuration(slot, MS);
    expect(Array.from(file.content)).toEqual(Array.from(slot.bytes));
  });

  it('writes MP4 as it is: no slot, no position write', async () => {
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.mp4', false);
    await sink.write(blobOf([0, 0, 0, 0x18, 0x66], 'video/mp4'));
    await sink.write(blobOf([9, 9], 'video/mp4'));
    const result = await sink.finish(MS);
    expect(result.durationFixed).toBe(false);
    expect(file.positionWrites).toEqual([]);
    expect(Array.from(file.content)).toEqual([0, 0, 0, 0x18, 0x66, 9, 9]);
    expect(file.closed).toBe(true);
  });

  it('a first chunk that is not a WebM head is written unchanged and reported as not fixed', async () => {
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.webm', true);
    await sink.write(blobOf([1, 2, 3]));
    const result = await sink.finish(MS);
    expect(result).toMatchObject({ durationFixed: false, bytes: 3 });
    expect(Array.from(file.content)).toEqual([1, 2, 3]);
  });

  it('a duration that cannot be written does not lose the file: it is still committed', async () => {
    const webm = buildWebm();
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.webm', true);
    await sink.write(blobOf(webm.bytes));
    file.failPositionWrite = true;
    const result = await sink.finish(MS);
    expect(result.durationFixed).toBe(false);
    expect(file.closed).toBe(true);
  });

  it('a commit that fails is reported to the caller', async () => {
    const file = new FakeFile();
    const sink = new FileSystemSink(file, 'r.webm', true);
    await sink.write(blobOf([1]));
    file.failClose = true;
    await expect(sink.finish(MS)).rejects.toThrow('commit failed');
  });

  it('a write that fails (disk full) rejects, so the recorder can stop', async () => {
    const file = new FakeFile();
    file.failWriteAt = 2;
    const sink = new FileSystemSink(file, 'r.webm', true);
    await sink.write(blobOf([1]));
    await expect(sink.write(blobOf([2]))).rejects.toMatchObject({ name: 'QuotaExceededError' });
  });

  it('abort never throws', async () => {
    const file = new FakeFile();
    const failing: WritableLike = { write: (d) => file.write(d), close: () => file.close(), abort: () => Promise.reject(new Error('gone')) };
    const sink = new FileSystemSink(failing, 'r.webm', true);
    await expect(sink.abort()).resolves.toBeUndefined();
  });
});

describe('BlobSink', () => {
  it('assembles the chunks, writes the duration into a WebM and hands it to the download', async () => {
    const webm = buildWebm({ seekHead: true, clusterBytes: 100 });
    const downloads: { blob: Blob; name: string }[] = [];
    const sink = new BlobSink('video/webm;codecs=vp9,opus', 'r.webm', (blob, name) => downloads.push({ blob, name }));
    await sink.write(blobOf(webm.bytes.subarray(0, 80)));
    await sink.write(blobOf(webm.bytes.subarray(80)));
    const result = await sink.finish(MS);
    expect(result).toEqual({ mode: 'download', fileName: 'r.webm', bytes: webm.bytes.length, durationFixed: true });
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.name).toBe('r.webm');
    const bytes = new Uint8Array(await (downloads[0] as { blob: Blob }).blob.arrayBuffer());
    expect(parse(bytes).durationTicks).toBe(MS);
    expect(bytes.length).toBe(webm.bytes.length + 11);
  });

  it('does not touch an MP4', async () => {
    const downloads: Blob[] = [];
    const sink = new BlobSink('video/mp4', 'r.mp4', (blob) => downloads.push(blob));
    await sink.write(blobOf([0, 0, 0, 0x18], 'video/mp4'));
    const result = await sink.finish(MS);
    expect(result.durationFixed).toBe(false);
    expect(downloads[0]?.size).toBe(4);
    expect(downloads[0]?.type).toBe('video/mp4');
  });

  it('abort drops the chunks', async () => {
    const downloads: Blob[] = [];
    const sink = new BlobSink('video/webm', 'r.webm', (b) => downloads.push(b));
    await sink.write(blobOf([1]));
    await sink.abort();
    const result = await sink.finish(MS);
    expect(result.bytes).toBe(1); // counted when written, but nothing is left to assemble
    expect(downloads[0]?.size).toBe(0);
  });
});

describe('openRecordingSink', () => {
  const download = (): void => undefined;

  it('without the File System Access API: a download sink', async () => {
    const sink = await openRecordingSink({ download }, { mime: 'video/webm', fileName: 'r.webm' });
    expect(sink).toBeInstanceOf(BlobSink);
    if (sink !== 'cancelled') expect(sink.mode).toBe('download');
  });

  it('with the picker: a disk sink on the chosen file, with the right accepted type', async () => {
    const file = new FakeFile();
    const calls: Parameters<SavePicker>[0][] = [];
    const picker: SavePicker = (options) => {
      calls.push(options);
      const handle: FileHandleLike = { createWritable: () => Promise.resolve(file) };
      return Promise.resolve(handle);
    };
    const sink = await openRecordingSink({ showSaveFilePicker: picker, download }, { mime: 'video/webm;codecs=vp9,opus', fileName: 'r.webm' });
    expect(sink).toBeInstanceOf(FileSystemSink);
    expect(calls[0]?.suggestedName).toBe('r.webm');
    expect(calls[0]?.types[0]?.accept).toEqual({ 'video/webm': ['.webm'] });
    const mp4 = await openRecordingSink({ showSaveFilePicker: picker, download }, { mime: 'video/mp4;codecs=avc1', fileName: 'r.mp4' });
    expect(mp4).toBeInstanceOf(FileSystemSink);
    expect(calls[1]?.types[0]?.accept).toEqual({ 'video/mp4': ['.mp4'] });
  });

  it('closing the picker cancels (AbortError)', async () => {
    const picker: SavePicker = () => Promise.reject(domError('AbortError'));
    expect(await openRecordingSink({ showSaveFilePicker: picker, download }, { mime: 'video/webm', fileName: 'r.webm' })).toBe('cancelled');
  });

  it.each(['SecurityError', 'NotAllowedError', 'TypeError'])('a picker that is refused (%s) falls back to the download', async (name) => {
    const picker: SavePicker = () => Promise.reject(domError(name));
    const sink = await openRecordingSink({ showSaveFilePicker: picker, download }, { mime: 'video/webm', fileName: 'r.webm' });
    expect(sink).toBeInstanceOf(BlobSink);
  });

  it('a file that cannot be opened for writing falls back to the download', async () => {
    const picker: SavePicker = () => Promise.resolve({ createWritable: () => Promise.reject(domError('NotAllowedError')) });
    expect(await openRecordingSink({ showSaveFilePicker: picker, download }, { mime: 'video/webm', fileName: 'r.webm' })).toBeInstanceOf(BlobSink);
  });

  it('the download of the fallback goes through the injected function', async () => {
    const seen: string[] = [];
    const sink = await openRecordingSink({ download: (_b, n) => seen.push(n) }, { mime: 'video/mp4', fileName: 'r.mp4' });
    if (sink === 'cancelled') throw new Error('cancelled');
    await sink.write(blobOf([1], 'video/mp4'));
    await sink.finish(1);
    expect(seen).toEqual(['r.mp4']);
  });
});

describe('isQuotaError', () => {
  it('knows the ways a full disk is reported', () => {
    expect(isQuotaError(domError('QuotaExceededError'))).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error('Not enough space on the disk'))).toBe(true);
    expect(isQuotaError(new Error('storage quota exceeded'))).toBe(true);
    expect(isQuotaError(domError('NotAllowedError'))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError('QuotaExceededError')).toBe(false);
  });
});
