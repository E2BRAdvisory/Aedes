/**
 * Duration patch for the WebM files produced by `MediaRecorder` (01 section 5.10).
 *
 * A live recording is written without knowing its length, so the `Info` element of the `Segment` has no `Duration`
 * and players show "0:00" or refuse to seek. The fix is written from the Matroska/EBML layout, not from any library:
 *
 *   EBML header | Segment { SeekHead?, Info { TimecodeScale, Duration? ... }, Tracks, Cluster ... }
 *
 *  - an element is `ID` (1..4 bytes, the length marker stays part of the value), `size` (1..8 byte variable integer,
 *    value bits all ones = unknown size) and the payload;
 *  - `Duration` (ID 0x4489) is a big-endian float (4 or 8 bytes) counted in `TimecodeScale` nanosecond units (default
 *    1 000 000, so milliseconds);
 *  - when `Duration` is missing it is appended to `Info`, which makes `Info` longer: its size field is rewritten, a
 *    known `Segment` size grows by the same amount and every `SeekHead` position that points behind `Info` is moved.
 *    A file that carries `Cues` (absolute cluster positions far into the file) is left alone: `null` is returned.
 *
 * Only the head of the file (everything before the first `Cluster`) is ever read or rebuilt: `fixWebmDuration` does
 * not load the recording in memory, it composes `[patched head, blob.slice(rest)]`. The streaming sink uses
 * `prepareWebmDuration` on the first chunk and overwrites the reserved slot once the length is known.
 * Every function returns `null` (never throws) when the bytes do not look like what is expected: the file is then
 * saved untouched.
 */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CLUSTER = 0x1f43b675;
const ID_CUES = 0x1c53bb6b;

/** Default `TimecodeScale`: one tick is one millisecond. */
const DEFAULT_TIMECODE_SCALE = 1_000_000;
/** How much of the file start is enough to hold the headers of a live recording (Chromium and Firefox write a few hundred bytes). */
export const WEBM_HEAD_BYTES = 64 * 1024;

interface Element {
  id: number;
  /** Offset of the first ID byte. */
  start: number;
  headerLength: number;
  sizeLength: number;
  /** `null` = unknown size. */
  size: number | null;
  dataStart: number;
  /** End of the payload; the end of the buffer for an unknown size. */
  dataEnd: number;
}

function readId(bytes: Uint8Array, pos: number): { id: number; length: number } | null {
  const first = bytes[pos];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23; // 0x80 -> 1 ... 0x08 -> 4
  if (length < 1 || length > 4 || pos + length > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + (bytes[pos + i] as number);
  return { id, length };
}

function readSize(bytes: Uint8Array, pos: number): { value: number | null; length: number } | null {
  const first = bytes[pos];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23; // 0x80 -> 1 ... 0x01 -> 8
  if (length < 1 || length > 8 || pos + length > bytes.length) return null;
  let value = first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const b = bytes[pos + i] as number;
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  if (allOnes) return { value: null, length };
  return Number.isSafeInteger(value) ? { value, length } : null;
}

function readElement(bytes: Uint8Array, pos: number, limit: number): Element | null {
  const id = readId(bytes, pos);
  if (id === null) return null;
  const size = readSize(bytes, pos + id.length);
  if (size === null) return null;
  const dataStart = pos + id.length + size.length;
  if (dataStart > limit) return null;
  const dataEnd = size.value === null ? limit : dataStart + size.value;
  return { id: id.id, start: pos, headerLength: id.length + size.length, sizeLength: size.length, size: size.value, dataStart, dataEnd };
}

/** Smallest size-field length that holds `value` (the all-ones pattern of each length is reserved for "unknown"). */
function minimalSizeLength(value: number): number {
  for (let length = 1; length <= 8; length++) {
    if (value < 2 ** (7 * length) - 1) return length;
  }
  return 8;
}

function encodeSize(value: number, length: number): Uint8Array | null {
  if (!Number.isSafeInteger(value) || value < 0 || length < 1 || length > 8 || value >= 2 ** (7 * length) - 1) return null;
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  out[0] = (out[0] as number) | (0x80 >> (length - 1));
  return out;
}

function readUint(bytes: Uint8Array, pos: number, length: number): number | null {
  if (length < 1 || length > 7 || pos + length > bytes.length) return null; // wider than 7 bytes cannot be an offset here
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + (bytes[pos + i] as number);
  return value;
}

function writeUint(bytes: Uint8Array, pos: number, length: number, value: number): boolean {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * length)) return false;
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    bytes[pos + i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return true;
}

/** What `prepareWebmDuration` returns. */
export interface WebmDurationSlot {
  /** The head of the file with the `Duration` slot in place (a copy; the input is untouched). Longer than the input when the slot was added. */
  bytes: Uint8Array<ArrayBuffer>;
  /** How many bytes the head grew by (0 when the file already had a `Duration`). */
  growth: number;
  /** Offset in `bytes` of the first byte of the `Duration` payload. */
  offset: number;
  /** 4 or 8. */
  size: 4 | 8;
  /** Nanoseconds per tick. */
  timecodeScale: number;
}

interface Located {
  segment: Element;
  info: Element;
  seekPositions: { pos: number; length: number }[];
  hasCues: boolean;
  timecodeScale: number;
  duration: { pos: number; size: 4 | 8 } | null;
}

function locate(head: Uint8Array): Located | null {
  const limit = head.length;
  const ebml = readElement(head, 0, limit);
  if (ebml?.id !== ID_EBML || ebml.size === null || ebml.dataEnd > limit) return null;
  const segment = readElement(head, ebml.dataEnd, limit);
  if (segment?.id !== ID_SEGMENT) return null;

  let info: Element | null = null;
  const seekPositions: { pos: number; length: number }[] = [];
  let hasCues = false;
  let pos = segment.dataStart;
  while (pos < limit) {
    const el = readElement(head, pos, limit);
    if (el === null || el.id === ID_CLUSTER) break;
    if (el.size === null || el.dataEnd > limit) {
      if (el.id === ID_INFO) return null; // incomplete or unbounded Info: cannot be rebuilt
      break;
    }
    if (el.id === ID_INFO) info = el;
    else if (el.id === ID_SEEKHEAD) {
      let sp = el.dataStart;
      while (sp < el.dataEnd) {
        const seek = readElement(head, sp, el.dataEnd);
        if (seek === null || seek.size === null) break;
        if (seek.id === ID_SEEK) {
          let id: number | null = null;
          let position: { pos: number; length: number } | null = null;
          let cp = seek.dataStart;
          while (cp < seek.dataEnd) {
            const child = readElement(head, cp, seek.dataEnd);
            if (child === null || child.size === null) break;
            if (child.id === ID_SEEK_ID) id = readUint(head, child.dataStart, child.size);
            else if (child.id === ID_SEEK_POSITION) position = { pos: child.dataStart, length: child.size };
            cp = child.dataEnd;
          }
          if (id === ID_CUES) hasCues = true;
          if (position !== null) seekPositions.push(position);
        }
        sp = seek.dataEnd;
      }
    } else if (el.id === ID_CUES) hasCues = true;
    pos = el.dataEnd;
  }
  if (info === null || info.size === null) return null;

  let timecodeScale = DEFAULT_TIMECODE_SCALE;
  let duration: Located['duration'] = null;
  let ip = info.dataStart;
  while (ip < info.dataEnd) {
    const el = readElement(head, ip, info.dataEnd);
    if (el === null || el.size === null) return null;
    if (el.id === ID_TIMECODE_SCALE) {
      const v = readUint(head, el.dataStart, el.size);
      if (v === null || v === 0) return null;
      timecodeScale = v;
    } else if (el.id === ID_DURATION) {
      if (el.size !== 4 && el.size !== 8) return null;
      duration = { pos: el.dataStart, size: el.size };
    }
    ip = el.dataEnd;
  }
  return { segment, info, seekPositions, hasCues, timecodeScale, duration };
}

/**
 * Makes room for the duration in the head of a WebM file: returns a copy of `head` with a `Duration` element (value 0)
 * and where it is; `applyWebmDuration` then writes the real value. `head` must hold everything up to the first `Cluster`
 * (the first chunk of a recording does; the first {@link WEBM_HEAD_BYTES} of a file do). `null` when the bytes are not a
 * WebM head this module can rebuild (not WebM, unknown-size `Info`, `Cues` present, a size field that would overflow).
 */
export function prepareWebmDuration(head: Uint8Array): WebmDurationSlot | null {
  const found = locate(head);
  if (found === null || found.hasCues) return null;
  const { segment, info } = found;

  if (found.duration !== null) {
    return { bytes: head.slice(), growth: 0, offset: found.duration.pos, size: found.duration.size, timecodeScale: found.timecodeScale };
  }

  const infoSize = info.size as number;
  const slotLength = 2 + 1 + 8; // ID 0x4489, size field 0x88, float64
  const newPayloadLength = infoSize + slotLength;
  const newSizeLength = Math.max(info.sizeLength, minimalSizeLength(newPayloadLength));
  const newSizeField = encodeSize(newPayloadLength, newSizeLength);
  if (newSizeField === null) return null;
  const idLength = info.headerLength - info.sizeLength;
  const growth = newSizeLength - info.sizeLength + slotLength;

  const out = head.slice();
  // 1. a known Segment size grows by the same amount, in a field of the same width
  if (segment.size !== null) {
    const idLen = segment.headerLength - segment.sizeLength;
    const field = encodeSize(segment.size + growth, segment.sizeLength);
    if (field === null) return null;
    out.set(field, segment.start + idLen);
  }
  // 2. seek positions (relative to the Segment payload) that point behind Info move by `growth`
  const infoPosition = info.start - segment.dataStart;
  for (const sp of found.seekPositions) {
    const value = readUint(out, sp.pos, sp.length);
    if (value === null) return null;
    if (value > infoPosition && !writeUint(out, sp.pos, sp.length, value + growth)) return null;
  }
  // 3. splice the rebuilt Info in
  const result = new Uint8Array(out.length + growth);
  result.set(out.subarray(0, info.start), 0);
  let w = info.start;
  result.set(out.subarray(info.start, info.start + idLength), w);
  w += idLength;
  result.set(newSizeField, w);
  w += newSizeLength;
  result.set(out.subarray(info.dataStart, info.dataEnd), w);
  w += infoSize;
  result.set([0x44, 0x89, 0x88], w);
  w += 3;
  const offset = w;
  w += 8; // payload left at zero
  result.set(out.subarray(info.dataEnd), w);
  return { bytes: result, growth, offset, size: 8, timecodeScale: found.timecodeScale };
}

/** Big-endian bytes of the duration, as the slot wants them (float32 or float64 in `TimecodeScale` ticks). */
export function encodeWebmDuration(slot: Pick<WebmDurationSlot, 'size' | 'timecodeScale'>, durationMs: number): Uint8Array {
  const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const ticks = (ms * 1_000_000) / slot.timecodeScale;
  const out = new Uint8Array(slot.size);
  const view = new DataView(out.buffer);
  if (slot.size === 8) view.setFloat64(0, ticks, false);
  else view.setFloat32(0, ticks, false);
  return out;
}

/** Writes the duration into `slot.bytes`. */
export function applyWebmDuration(slot: WebmDurationSlot, durationMs: number): void {
  slot.bytes.set(encodeWebmDuration(slot, durationMs), slot.offset);
}

/**
 * The recording with its duration written. Reads only the head of `blob`; the rest is referenced, not copied.
 * Resolves with `blob` itself when the file is not a WebM this module can patch (check `result === blob`).
 */
export async function fixWebmDuration(blob: Blob, durationMs: number): Promise<Blob> {
  try {
    const headLength = Math.min(blob.size, WEBM_HEAD_BYTES);
    const head = new Uint8Array(await blob.slice(0, headLength).arrayBuffer());
    const slot = prepareWebmDuration(head);
    if (slot === null) return blob;
    applyWebmDuration(slot, durationMs);
    return new Blob([slot.bytes, blob.slice(headLength)], { type: blob.type });
  } catch {
    return blob;
  }
}
