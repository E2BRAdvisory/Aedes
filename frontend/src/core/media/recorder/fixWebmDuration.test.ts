import { describe, expect, it } from 'vitest';

import { applyWebmDuration, encodeWebmDuration, fixWebmDuration, prepareWebmDuration, WEBM_HEAD_BYTES } from './fixWebmDuration';
import { buildWebm, idValue, IDS, parse } from './testing/webmFixture';

const MS = 83_250; // 1:23.25

function patched(o: Parameters<typeof buildWebm>[0] = {}, durationMs = MS) {
  const webm = buildWebm(o);
  const slot = prepareWebmDuration(webm.bytes);
  if (slot === null) throw new Error('expected a slot');
  applyWebmDuration(slot, durationMs);
  return { webm, slot, out: slot.bytes, parsed: parse(slot.bytes) };
}

describe('prepareWebmDuration: Duration added to a live recording', () => {
  it('appends Duration to Info, with Info consistent and the value in timecode ticks', () => {
    const { webm, slot, out, parsed } = patched();
    expect(parse(webm.bytes).durationTicks).toBeNull();
    expect(parsed.durationTicks).toBe(MS); // default scale: one tick is a millisecond
    expect(parsed.infoChildrenTotal).toBe(parsed.infoDeclared);
    expect(slot.growth).toBe(11);
    expect(out.length).toBe(webm.bytes.length + 11);
    expect(slot.size).toBe(8);
  });

  it('keeps everything after Info byte for byte, and everything before it except the rewritten fields', () => {
    const { webm, out } = patched();
    const tail = webm.bytes.subarray(webm.tracksStart);
    expect(Array.from(out.subarray(out.length - tail.length))).toEqual(Array.from(tail));
    expect(Array.from(out.subarray(0, webm.infoStart))).toEqual(Array.from(webm.bytes.subarray(0, webm.infoStart))); // unknown Segment size, no SeekHead
  });

  it('respects another TimecodeScale (duration is in units of the scale)', () => {
    const { parsed } = patched({ timecodeScale: 1000 }, 2000); // 1 tick = 1 microsecond: 2 s = 2 000 000 ticks
    expect(parsed.timecodeScale).toBe(1000);
    expect(parsed.durationTicks).toBe(2_000_000);
  });

  it('grows a known Segment size by the inserted bytes', () => {
    const { webm, slot, parsed, out } = patched({ segmentSizeKnown: true });
    expect(parse(webm.bytes).segmentSize).toBe(webm.bytes.length - webm.segmentStart);
    expect(parsed.segmentSize).toBe(out.length - parsed.segmentStart);
    expect(slot.growth).toBe(11);
  });

  it('moves the SeekHead positions that point behind Info and leaves the earlier ones', () => {
    const { webm, out, parsed } = patched({ seekHead: true, segmentSizeKnown: true });
    expect(parsed.seeks).toHaveLength(3);
    // each entry must point at the ID of the element it names, in the NEW layout
    for (const seek of parsed.seeks) {
      const at = parsed.segmentStart + seek.position;
      const id = Array.from(out.subarray(at, at + 4));
      const expected = seek.id === idValue(IDS.Info) ? IDS.Info : seek.id === idValue(IDS.Tracks) ? IDS.Tracks : IDS.Cluster;
      expect(id).toEqual(Array.from(expected));
    }
    // and the original file was not touched
    expect(parse(webm.bytes).seeks.find((s) => s.id === idValue(IDS.Info))?.position).toBe(parsed.seeks.find((s) => s.id === idValue(IDS.Info))?.position);
  });

  it('widens the Info size field when the new size no longer fits (1 -> 2 bytes) and still adds up', () => {
    // payload 3+4+4 = ... pad Info to 120 bytes: 120 + 11 = 131 > 126
    const { webm, slot, parsed, out } = patched({ infoPadding: 108, seekHead: true, segmentSizeKnown: true });
    expect(parse(webm.bytes).infoSizeLength).toBe(1);
    expect(parsed.infoSizeLength).toBe(2);
    expect(parsed.infoChildrenTotal).toBe(parsed.infoDeclared);
    expect(slot.growth).toBe(12);
    expect(parsed.segmentSize).toBe(out.length - parsed.segmentStart);
    for (const seek of parsed.seeks) {
      const at = parsed.segmentStart + seek.position;
      expect(out[at]).toBe(seek.id === idValue(IDS.Info) ? 0x15 : seek.id === idValue(IDS.Tracks) ? 0x16 : 0x1f);
    }
  });

  it('keeps an 8 byte Info size field as it is', () => {
    const { parsed } = patched({ infoSizeLength: 8 });
    expect(parsed.infoSizeLength).toBe(8);
    expect(parsed.infoChildrenTotal).toBe(parsed.infoDeclared);
  });

  it('is deterministic: the same input gives the same bytes', () => {
    const a = patched().out;
    const b = patched().out;
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe('prepareWebmDuration: Duration already there', () => {
  it('overwrites a float64 in place without moving anything', () => {
    const webm = buildWebm({ duration: { size: 8, ticks: 5 }, seekHead: true });
    const slot = prepareWebmDuration(webm.bytes);
    expect(slot).not.toBeNull();
    if (slot === null) return;
    expect(slot.growth).toBe(0);
    expect(slot.bytes.length).toBe(webm.bytes.length);
    applyWebmDuration(slot, MS);
    expect(parse(slot.bytes).durationTicks).toBe(MS);
    expect(parse(webm.bytes).durationTicks).toBe(5); // the input is never modified
  });

  it('overwrites a float32', () => {
    const webm = buildWebm({ duration: { size: 4, ticks: 5 } });
    const slot = prepareWebmDuration(webm.bytes);
    if (slot === null) throw new Error('slot');
    expect(slot.size).toBe(4);
    applyWebmDuration(slot, 1000);
    expect(parse(slot.bytes).durationTicks).toBe(1000);
  });
});

describe('prepareWebmDuration: files it must not touch', () => {
  it('returns null for something that is not WebM', () => {
    expect(prepareWebmDuration(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]))).toBeNull(); // MP4 ftyp
    expect(prepareWebmDuration(new Uint8Array())).toBeNull();
    expect(prepareWebmDuration(new Uint8Array(64))).toBeNull();
  });

  it('returns null when a Cues element is announced (absolute cluster positions would go stale)', () => {
    expect(prepareWebmDuration(buildWebm({ seekHead: true, cuesInSeekHead: true }).bytes)).toBeNull();
  });

  it('returns null when Info is cut short', () => {
    const webm = buildWebm();
    expect(prepareWebmDuration(webm.bytes.subarray(0, webm.infoStart + 6))).toBeNull();
  });

  it('returns null when there is no Info before the first Cluster', () => {
    const webm = buildWebm();
    // cut right after the Segment header: Cluster-less, Info-less
    expect(prepareWebmDuration(webm.bytes.subarray(0, webm.segmentStart))).toBeNull();
  });

  it('returns null when a known Segment size field would overflow (never writes a wrong size)', () => {
    // a 2 byte field holds at most 16382; 16380 + the 11 inserted bytes does not fit
    expect(prepareWebmDuration(buildWebm({ segmentSizeOverride: { length: 2, value: 16380 } }).bytes)).toBeNull();
    // while a value that fits is patched
    const ok = prepareWebmDuration(buildWebm({ segmentSizeOverride: { length: 2, value: 16000 } }).bytes);
    expect(ok).not.toBeNull();
    expect(parse(ok?.bytes ?? new Uint8Array()).segmentSize).toBe(16011);
  });

  it('never throws on arbitrary or truncated bytes', () => {
    const webm = buildWebm({ seekHead: true, segmentSizeKnown: true });
    for (let cut = 0; cut <= webm.bytes.length; cut++) expect(() => prepareWebmDuration(webm.bytes.subarray(0, cut))).not.toThrow();
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let i = 0; i < 300; i++) {
      const copy = webm.bytes.slice();
      for (let k = 0; k < 4; k++) copy[rnd() % copy.length] = rnd() & 0xff;
      expect(() => {
        const slot = prepareWebmDuration(copy);
        if (slot !== null) applyWebmDuration(slot, 1234);
      }).not.toThrow();
    }
  });
});

describe('encodeWebmDuration', () => {
  it('sanitises a bad duration to zero', () => {
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      const bytes = encodeWebmDuration({ size: 8, timecodeScale: 1_000_000 }, bad);
      expect(new DataView(bytes.buffer).getFloat64(0)).toBe(0);
    }
  });
});

describe('fixWebmDuration (blob)', () => {
  it('composes the patched head and the untouched rest of the recording', async () => {
    const webm = buildWebm({ clusterBytes: 5000, seekHead: true });
    const blob = new Blob([webm.bytes], { type: 'video/webm' });
    const fixed = await fixWebmDuration(blob, MS);
    expect(fixed).not.toBe(blob);
    expect(fixed.type).toBe('video/webm');
    expect(fixed.size).toBe(blob.size + 11);
    const bytes = new Uint8Array(await fixed.arrayBuffer());
    expect(parse(bytes).durationTicks).toBe(MS);
    // the cluster payload is preserved
    const original = webm.bytes.subarray(webm.clusterStart);
    expect(Array.from(bytes.subarray(bytes.length - original.length))).toEqual(Array.from(original));
  });

  it('works when the whole file is larger than the head window (reads only the head)', async () => {
    const webm = buildWebm({ clusterBytes: WEBM_HEAD_BYTES + 1000 });
    const blob = new Blob([webm.bytes], { type: 'video/webm' });
    const fixed = await fixWebmDuration(blob, MS);
    expect(fixed.size).toBe(blob.size + 11);
    const bytes = new Uint8Array(await fixed.arrayBuffer());
    expect(parse(bytes).durationTicks).toBe(MS);
    expect(bytes.length).toBe(webm.bytes.length + 11);
  });

  it('returns the same blob when it cannot patch it', async () => {
    const mp4 = new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' });
    expect(await fixWebmDuration(mp4, MS)).toBe(mp4);
    const empty = new Blob([], { type: 'video/webm' });
    expect(await fixWebmDuration(empty, MS)).toBe(empty);
  });
});
