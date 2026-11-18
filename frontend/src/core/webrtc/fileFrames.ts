/**
 * `file-transfer` data frames ([02] 7.4.1), channel 1. All numbers big-endian:
 *
 *   offset 0  u8   version     0x01                  (02 section 7.4.1, DCFileFrameVersion)
 *   offset 1  u8   frameType   0x01 = DATA           (other values reserved: the frame is dropped)
 *   offset 2  u16  flags       bit0 = LAST, others 0
 *   offset 4  16 B transferId  raw bytes (32 hex chars in the JSON messages)
 *   offset 20 u32  seq         chunk index; the byte offset of a chunk is `seq * chunkPayload`
 *   offset 24 ...  payload
 *
 * The constants are the shared ones of `protocol.gen.ts` (`DCFile*`); nothing is re-declared here.
 */
import { DCFileDefaultFrameBytes, DCFileFlagLast, DCFileFrameHeaderBytes, DCFileFrameTypeData, DCFileFrameVersion, DCFileTransferIDBytes } from '../signaling/protocol.gen';

export const FRAME_HEADER_BYTES = DCFileFrameHeaderBytes;
export const MAX_SEQ = 0xffff_ffff;

const HEX = /^[0-9a-f]{32}$/;

export function transferIdToBytes(id: string): Uint8Array | null {
  if (!HEX.test(id)) return null;
  const out = new Uint8Array(DCFileTransferIDBytes);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (const v of b) s += v.toString(16).padStart(2, '0');
  return s;
}

/** Builds one DATA frame. Throws `RangeError` for an id or a sequence outside the format, or a frame above `DCFileDefaultFrameBytes`. */
export function encodeDataFrame(transferId: string, seq: number, last: boolean, payload: Uint8Array): ArrayBuffer {
  const id = transferIdToBytes(transferId);
  if (id === null) throw new RangeError('transferId');
  if (!Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) throw new RangeError('seq');
  if (payload.byteLength === 0 || FRAME_HEADER_BYTES + payload.byteLength > DCFileDefaultFrameBytes) throw new RangeError('payload');
  const buf = new ArrayBuffer(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, DCFileFrameVersion);
  view.setUint8(1, DCFileFrameTypeData);
  view.setUint16(2, last ? DCFileFlagLast : 0);
  new Uint8Array(buf, 4, DCFileTransferIDBytes).set(id);
  view.setUint32(20, seq);
  new Uint8Array(buf, FRAME_HEADER_BYTES).set(payload);
  return buf;
}

export interface DataFrame {
  transferId: string;
  seq: number;
  last: boolean;
  /** Reserved flag bits that are set (a conforming sender sends 0). */
  reservedFlags: number;
  /** A view on the received buffer (no copy). May be empty: the consumer rejects it. */
  payload: Uint8Array;
}

/** `null` for a frame to drop: shorter than the header, unknown version or unknown frame type ([02] 7.4.1). */
export function decodeDataFrame(buf: ArrayBuffer): DataFrame | null {
  if (buf.byteLength < FRAME_HEADER_BYTES) return null;
  const view = new DataView(buf);
  if (view.getUint8(0) !== DCFileFrameVersion || view.getUint8(1) !== DCFileFrameTypeData) return null;
  const flags = view.getUint16(2);
  return {
    transferId: bytesToHex(new Uint8Array(buf, 4, DCFileTransferIDBytes)),
    seq: view.getUint32(20),
    last: (flags & DCFileFlagLast) !== 0,
    reservedFlags: flags & ~DCFileFlagLast & 0xffff,
    payload: new Uint8Array(buf, FRAME_HEADER_BYTES),
  };
}
