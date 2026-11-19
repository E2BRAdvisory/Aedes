/**
 * Awareness (cursor / presence) messages from a peer are untrusted data. Instead of handing the bytes to y-protocols,
 * the provider decodes them here, checks every entry and re-encodes a clean update:
 *  - at most `MAX_ENTRIES` entries and `MAX_STATE_CHARS` per state;
 *  - the state is rebuilt from a whitelist: `{ user: { name, color }, cursor? }`;
 *  - `user.name` is the server-attested name of the channel owner (`nameOf`), or a normalised text, never markup;
 *  - `user.color` is derived from the peer id (the colour sent by the peer is discarded);
 *  - `cursor` keeps only Yjs relative-position fields with their expected types.
 * Rendering is somebody else's job (and must use text nodes), this module only produces plain data.
 */
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

import { normalizeText } from '../../signaling/normalize';

export const MAX_ENTRIES = 8;
export const MAX_STATE_CHARS = 2048;
export const MAX_AWARENESS_BYTES = 8 * 1024;
export const NAME_MAX_LEN = 64;
export const FALLBACK_NAME = 'Guest';

export interface RelPos {
  type: { client: number; clock: number } | null;
  tname: string | null;
  item: { client: number; clock: number } | null;
  assoc: number;
}

export interface AwarenessUser {
  name: string;
  color: string;
}

export interface AwarenessState {
  user: AwarenessUser;
  cursor?: { anchor: RelPos; head: RelPos };
}

export interface AwarenessEntry {
  clientID: number;
  clock: number;
  /** `null` = the client went away. */
  state: AwarenessState | null;
}

/** A colour derived from the peer id: `hsl()` with fixed saturation and lightness, so it cannot carry anything else. */
export function peerColor(peerId: string): string {
  let h = 2166136261;
  for (let i = 0; i < peerId.length; i++) h = Math.imul(h ^ peerId.charCodeAt(i), 16777619);
  return `hsl(${String((h >>> 0) % 360)} 62% 56%)`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function cleanId(v: unknown): { client: number; clock: number } | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isCount(v['client']) || !isCount(v['clock'])) return undefined;
  return { client: v['client'], clock: v['clock'] };
}

function cleanRel(v: unknown): RelPos | null {
  if (!isObj(v)) return null;
  const type = v['type'] === undefined ? null : cleanId(v['type']);
  const item = v['item'] === undefined ? null : cleanId(v['item']);
  const tname = v['tname'] === undefined || v['tname'] === null ? null : v['tname'];
  const assoc = v['assoc'] === undefined ? 0 : v['assoc'];
  if (type === undefined || item === undefined) return null;
  if (tname !== null && (typeof tname !== 'string' || tname.length > 64)) return null;
  if (typeof assoc !== 'number' || !Number.isInteger(assoc) || Math.abs(assoc) > 1) return null;
  return { type, tname, item, assoc };
}

/** `undefined` = reject the entry; `null` = removal. */
export function sanitizeState(raw: string, peerId: string, nameOf?: (peerId: string) => string | undefined): AwarenessState | null | undefined {
  if (raw.length > MAX_STATE_CHARS) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const user = isObj(v['user']) ? v['user'] : {};
  const attested = nameOf?.(peerId);
  const offered = typeof user['name'] === 'string' ? user['name'] : '';
  const name = normalizeText(attested ?? offered, { min: 1, max: NAME_MAX_LEN }) ?? FALLBACK_NAME;
  const out: AwarenessState = { user: { name, color: peerColor(peerId) } };
  const cursor = v['cursor'];
  if (isObj(cursor)) {
    const anchor = cleanRel(cursor['anchor']);
    const head = cleanRel(cursor['head']);
    if (anchor !== null && head !== null) out.cursor = { anchor, head };
  }
  return out;
}

export interface RawEntry {
  clientID: number;
  clock: number;
  json: string;
}

/** Splits an awareness update; `null` when it is malformed or over the limits. */
export function decodeAwarenessEntries(data: Uint8Array): RawEntry[] | null {
  if (data.byteLength > MAX_AWARENESS_BYTES) return null;
  try {
    const d = decoding.createDecoder(data);
    const n = decoding.readVarUint(d);
    if (n > MAX_ENTRIES) return null;
    const out: RawEntry[] = [];
    for (let i = 0; i < n; i++) {
      const clientID = decoding.readVarUint(d);
      const clock = decoding.readVarUint(d);
      const json = decoding.readVarString(d);
      out.push({ clientID, clock, json });
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeAwarenessEntries(entries: readonly AwarenessEntry[]): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, entries.length);
  for (const x of entries) {
    encoding.writeVarUint(e, x.clientID);
    encoding.writeVarUint(e, x.clock);
    encoding.writeVarString(e, JSON.stringify(x.state));
  }
  return encoding.toUint8Array(e);
}
