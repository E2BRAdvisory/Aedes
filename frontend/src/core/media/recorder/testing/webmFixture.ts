/** Builds small WebM heads and reads them back with a parser of its own (tests only: independent of `fixWebmDuration.ts`). */

export const IDS = {
  EBML: [0x1a, 0x45, 0xdf, 0xa3],
  Segment: [0x18, 0x53, 0x80, 0x67],
  SeekHead: [0x11, 0x4d, 0x9b, 0x74],
  Seek: [0x4d, 0xbb],
  SeekID: [0x53, 0xab],
  SeekPosition: [0x53, 0xac],
  Info: [0x15, 0x49, 0xa9, 0x66],
  TimecodeScale: [0x2a, 0xd7, 0xb1],
  Duration: [0x44, 0x89],
  MuxingApp: [0x4d, 0x80],
  Tracks: [0x16, 0x54, 0xae, 0x6b],
  Cluster: [0x1f, 0x43, 0xb6, 0x75],
  Cues: [0x1c, 0x53, 0xbb, 0x6b],
} as const;

export function sizeField(value: number, length: number): number[] {
  const out = new Array<number>(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  out[0] = (out[0] as number) | (0x80 >> (length - 1));
  return out;
}

export function element(id: readonly number[], payload: readonly number[], sizeLength = 1): number[] {
  return [...id, ...sizeField(payload.length, sizeLength), ...payload];
}

export function uintPayload(value: number, length: number): number[] {
  const out: number[] = new Array<number>(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
}

export interface WebmOptions {
  /** Known size in an 8 byte field; default unknown (live recording). */
  segmentSizeKnown?: boolean;
  /** Declare this Segment size in a field of this width instead of the real one (to provoke an overflow). */
  segmentSizeOverride?: { length: number; value: number };
  /** Width of the `Info` size field (libwebm writes 8, others 1). Default 1. */
  infoSizeLength?: number;
  /** Extra bytes in `Info` (a `MuxingApp` string) to move the size across a field-width boundary. */
  infoPadding?: number;
  duration?: { size: 4 | 8; ticks: number };
  timecodeScale?: number;
  seekHead?: boolean;
  cuesInSeekHead?: boolean;
  clusterBytes?: number;
}

export interface Webm {
  bytes: Uint8Array<ArrayBuffer>;
  /** Offset of the Segment payload. */
  segmentStart: number;
  infoStart: number;
  tracksStart: number;
  clusterStart: number;
}

export function buildWebm(o: WebmOptions = {}): Webm {
  const ebml = element(IDS.EBML, element([0x42, 0x82], Array.from('webm', (c) => c.charCodeAt(0))));
  const infoPayload: number[] = [];
  infoPayload.push(...element(IDS.TimecodeScale, uintPayload(o.timecodeScale ?? 1_000_000, 3)));
  infoPayload.push(...element(IDS.MuxingApp, new Array<number>(o.infoPadding ?? 4).fill(0x41)));
  if (o.duration !== undefined) {
    const buf = new DataView(new ArrayBuffer(o.duration.size));
    if (o.duration.size === 8) buf.setFloat64(0, o.duration.ticks);
    else buf.setFloat32(0, o.duration.ticks);
    infoPayload.push(...element(IDS.Duration, [...new Uint8Array(buf.buffer)]));
  }
  const info = element(IDS.Info, infoPayload, o.infoSizeLength ?? 1);
  const tracks = element(IDS.Tracks, [0xae, 0x83, 0xd7, 0x81, 0x01]);
  const cluster = [...IDS.Cluster, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...new Array<number>(o.clusterBytes ?? 40).fill(0xa3)];

  const seekEntries = (positions: number[]): number[] => {
    const targets: [readonly number[], number][] = [
      [IDS.Info, positions[0] as number],
      [IDS.Tracks, positions[1] as number],
      [IDS.Cluster, positions[2] as number],
    ];
    if (o.cuesInSeekHead === true) targets.push([IDS.Cues, 99999]);
    return targets.flatMap(([id, pos]) => element(IDS.Seek, [...element(IDS.SeekID, [...id]), ...element(IDS.SeekPosition, uintPayload(pos, 4))]));
  };
  const seekHeadLength = o.seekHead === true ? element(IDS.SeekHead, seekEntries([0, 0, 0]), 1).length : 0;
  const infoPos = seekHeadLength;
  const tracksPos = infoPos + info.length;
  const clusterPos = tracksPos + tracks.length;
  const seekHead = o.seekHead === true ? element(IDS.SeekHead, seekEntries([infoPos, tracksPos, clusterPos]), 1) : [];
  const children = [...seekHead, ...info, ...tracks, ...cluster];
  const segmentSizeLength = o.segmentSizeOverride?.length ?? 8;
  const segment =
    o.segmentSizeOverride !== undefined
      ? [...IDS.Segment, ...sizeField(o.segmentSizeOverride.value, segmentSizeLength), ...children]
      : o.segmentSizeKnown === true
      ? [...IDS.Segment, ...sizeField(children.length, 8), ...children]
      : [...IDS.Segment, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...children];
  const segmentStart = ebml.length + IDS.Segment.length + (o.segmentSizeOverride === undefined ? 8 : segmentSizeLength);
  return {
    bytes: Uint8Array.from([...ebml, ...segment]),
    segmentStart,
    infoStart: segmentStart + infoPos,
    tracksStart: segmentStart + tracksPos,
    clusterStart: segmentStart + clusterPos,
  };
}

// ---- reader ------------------------------------------------------------------------------------------------------

export interface Parsed {
  segmentSize: number | null;
  segmentStart: number;
  /** Info payload size as declared; the parser checks that the children add up to it. */
  infoDeclared: number;
  infoChildrenTotal: number;
  infoSizeLength: number;
  timecodeScale: number | null;
  durationTicks: number | null;
  seeks: { id: number; position: number }[];
  /** Absolute offsets of top-level children (Segment payload) by hex id. */
  offsets: Record<string, number>;
}

function readVint(b: Uint8Array, pos: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } {
  const first = b[pos] as number;
  let length = 1;
  while (length <= 8 && (first & (0x80 >> (length - 1))) === 0) length++;
  let value = keepMarker ? first : first & (0xff >> length);
  let ones = (first & (0xff >> length)) === 0xff >> length;
  for (let i = 1; i < length; i++) {
    value = value * 256 + (b[pos + i] as number);
    if (b[pos + i] !== 0xff) ones = false;
  }
  return { value, length, unknown: !keepMarker && ones };
}

export function parse(b: Uint8Array): Parsed {
  let pos = 0;
  const ebmlId = readVint(b, pos, true);
  const ebmlSize = readVint(b, pos + ebmlId.length, false);
  pos += ebmlId.length + ebmlSize.length + ebmlSize.value;
  const segId = readVint(b, pos, true);
  if (segId.value !== 0x18538067) throw new Error('no segment');
  const segSize = readVint(b, pos + segId.length, false);
  const segmentStart = pos + segId.length + segSize.length;
  const out: Parsed = {
    segmentSize: segSize.unknown ? null : segSize.value,
    segmentStart,
    infoDeclared: -1,
    infoChildrenTotal: -1,
    infoSizeLength: 0,
    timecodeScale: null,
    durationTicks: null,
    seeks: [],
    offsets: {},
  };
  pos = segmentStart;
  while (pos < b.length) {
    const id = readVint(b, pos, true);
    if (id.value === 0x1f43b675) {
      out.offsets[id.value.toString(16)] = pos;
      break;
    }
    const size = readVint(b, pos + id.length, false);
    const dataStart = pos + id.length + size.length;
    out.offsets[id.value.toString(16)] = pos;
    if (id.value === 0x1549a966) {
      out.infoDeclared = size.value;
      out.infoSizeLength = size.length;
      let ip = dataStart;
      let total = 0;
      while (ip < dataStart + size.value) {
        const cid = readVint(b, ip, true);
        const csize = readVint(b, ip + cid.length, false);
        const cdata = ip + cid.length + csize.length;
        if (cid.value === 0x2ad7b1) out.timecodeScale = readBig(b, cdata, csize.value);
        if (cid.value === 0x4489) {
          const view = new DataView(b.buffer, b.byteOffset + cdata, csize.value);
          out.durationTicks = csize.value === 8 ? view.getFloat64(0) : view.getFloat32(0);
        }
        total += cid.length + csize.length + csize.value;
        ip = cdata + csize.value;
      }
      out.infoChildrenTotal = total;
    }
    if (id.value === 0x114d9b74) {
      let sp = dataStart;
      while (sp < dataStart + size.value) {
        const sid = readVint(b, sp, true);
        const ssize = readVint(b, sp + sid.length, false);
        const sdata = sp + sid.length + ssize.length;
        let cp = sdata;
        let seekId = 0;
        let seekPos = 0;
        while (cp < sdata + ssize.value) {
          const cid = readVint(b, cp, true);
          const csize = readVint(b, cp + cid.length, false);
          const cdata = cp + cid.length + csize.length;
          if (cid.value === 0x53ab) seekId = readBig(b, cdata, csize.value);
          if (cid.value === 0x53ac) seekPos = readBig(b, cdata, csize.value);
          cp = cdata + csize.value;
        }
        out.seeks.push({ id: seekId, position: seekPos });
        sp = sdata + ssize.value;
      }
    }
    pos = dataStart + size.value;
  }
  return out;
}

function readBig(b: Uint8Array, pos: number, length: number): number {
  let v = 0;
  for (let i = 0; i < length; i++) v = v * 256 + (b[pos + i] as number);
  return v;
}

export function idValue(id: readonly number[]): number {
  return id.reduce((acc, byte) => acc * 256 + byte, 0);
}
