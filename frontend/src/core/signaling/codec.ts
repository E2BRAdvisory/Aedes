/**
 * Wire codec of the signaling client (02 sections 1.5, 2.1 and 2.8, receiving side).
 *
 * Outbound: `buildFrame` assembles the envelope of a C2S message from the generated types (key order and members as the
 * golden `c2s/*` fixtures), `serializeFrame` enforces `C2S_SPECS[type].maxBytes`.
 *
 * Inbound: `decodeFrame` runs the client-side mirror of the server pipeline and returns either the validated
 * `ServerToClient` message or the reason for discarding the frame. Order of the stages:
 *   1. size: whole frame <= `EnvelopeMaxBytes`, then <= `S2C_SPECS[type].maxBytes` once the type is known;
 *   2. JSON: depth <= `JSONDepthMax` (checked on the raw text before parsing), a valid object, then depth and token
 *      budget of the type (`maxDepth`, `maxTokens`; keys count as tokens, which is the stricter reading);
 *   3. envelope: `id`/`ackOf`/`senderId`/`targetPeerId` UUIDv7, `type` grammar, integer `timestamp`, `roomId` grammar;
 *      unknown top-level members are ignored and not copied;
 *   4. known type: an unknown S2C type is reported as `protocol.unknown_type` (the caller ignores it, logged once);
 *   5. payload: an absent payload becomes `{}`, a non-object one is `protocol.invalid_envelope`; then the per-type
 *      check of `payloads.ts`;
 *   6. identity (`senderId` is server-set): server-origin types never carry one, relays always do, and a relay is
 *      never addressed to somebody else nor sent by ourselves.
 * A discarded frame never throws; it is counted by the caller and never breaks the connection.
 *
 * `RelayCodec` is the hook for the `#clavis` layer (P4-T18): `wrap` runs on every outbound frame before it is
 * serialized, `unwrap` on every inbound frame after validation (return `null` to drop it).
 */
import { SignalingRequestError } from './ack';
import { isRecord, isRoomId, isUuidV7, normaliseErrorCode, S2C_PAYLOAD_CHECKS, utf8Length } from './payloads';
import { openMessage, sealFrame, type FieldSealer, type SealingOptions } from './sealedFields';
import {
  C2S_SPECS,
  EnvelopeMaxBytes,
  JSONDepthMax,
  MessageTypeMaxLen,
  MessageTypePattern,
  S2C_SPECS,
  type C2SMessageType,
  type C2SPayloadMap,
  type ClientToServer,
  type ErrorCode,
  type Msg,
  type S2CMessageType,
  type ServerToClient,
} from './protocol.gen';

export interface FrameParams {
  id: string;
  timestamp: number;
  roomId?: string | undefined;
  targetPeerId?: string | undefined;
}

export interface RelayCodec {
  wrap?(frame: ClientToServer): ClientToServer | Promise<ClientToServer>;
  unwrap?(msg: ServerToClient): ServerToClient | null | Promise<ServerToClient | null>;
}

/**
 * The `RelayCodec` of a room with `#clavis` (P4-T18): `wrap` seals the E2EE-eligible members of every outbound frame
 * (and throws, so nothing is sent, when one cannot be sealed); `unwrap` opens the members of every inbound message,
 * validates the plaintext with the receiving-side rules and drops the message (`null`) when it cannot be opened.
 * Types without sealed members pass through untouched. Without a clavis no codec is installed and nothing changes.
 * The key never reaches this file: it sits behind `FieldSealer` (see `sealedFields.ts` for the member table).
 */
export function createSealingRelayCodec(sealer: FieldSealer, options: SealingOptions = {}): RelayCodec {
  return {
    wrap: (frame) => sealFrame(frame, sealer),
    unwrap: (msg) => openMessage(msg, sealer, options),
  };
}

// ---- ids --------------------------------------------------------------------------------------------------------

const HEX = '0123456789abcdef';
const toHex = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += HEX.charAt(b >> 4) + HEX.charAt(b & 15);
  return s;
};

/** UUIDv7 (RFC 9562 section 5.7): 48-bit ms timestamp, version 7, variant 10, 74 random bits (`random` >= 10 bytes). */
export function uuidV7(nowMs: number, random: Uint8Array): string {
  const ts = Math.floor(nowMs).toString(16).padStart(12, '0').slice(-12);
  const r = toHex(random.subarray(0, 10));
  const variant = HEX.charAt((parseInt(r.charAt(3), 16) & 3) | 8);
  return `${ts.slice(0, 8)}-${ts.slice(8)}-7${r.slice(0, 3)}-${variant}${r.slice(4, 7)}-${r.slice(7, 19)}`;
}

// ---- outbound ---------------------------------------------------------------------------------------------------

/** The C2S envelope of `type`; only the members that are set are present, in the order of the golden fixtures. */
export function buildFrame<T extends C2SMessageType>(type: T, payload: C2SPayloadMap[T], p: FrameParams): ClientToServer {
  const frame: Msg<T, C2SPayloadMap[T]> = {
    id: p.id,
    type,
    ...(p.roomId !== undefined ? { roomId: p.roomId } : {}),
    ...(p.targetPeerId !== undefined ? { targetPeerId: p.targetPeerId } : {}),
    payload,
    timestamp: Math.trunc(p.timestamp),
  };
  return frame as ClientToServer;
}

/** JSON text of a frame; a frame over the budget of its type is refused here, before anything is sent. */
export function serializeFrame(frame: ClientToServer): string {
  const text = JSON.stringify(frame);
  const limit = C2S_SPECS[frame.type].maxBytes;
  if (utf8Length(text) > limit) {
    throw new SignalingRequestError('protocol.too_large', `${frame.type}: frame over ${String(limit)} bytes`);
  }
  return text;
}

// ---- inbound ----------------------------------------------------------------------------------------------------

export type DecodeFailureCode = Extract<
  ErrorCode,
  'protocol.too_large' | 'protocol.bad_json' | 'protocol.invalid_envelope' | 'protocol.unknown_type' | 'protocol.invalid_payload'
>;

export type DecodeResult =
  | { readonly ok: true; readonly msg: ServerToClient }
  | { readonly ok: false; readonly code: DecodeFailureCode; readonly type?: string; readonly field?: string };

export interface DecodeContext {
  /** Our own peerId once the session is established; enables the identity checks of stage 6. */
  selfPeerId?: string | null;
}

interface Scan {
  depth: number;
  tokens: number;
  tooDeep: boolean;
}

/** Allocation-free pass over the raw JSON text: nesting depth and token count (strings incl. keys, literals, openers). */
function scan(raw: string, depthLimit: number): Scan {
  let depth = 0;
  let maxDepth = 0;
  let tokens = 0;
  let inString = false;
  let inLiteral = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (inString) {
      if (c === 92) i++;
      else if (c === 34) inString = false;
      continue;
    }
    switch (c) {
      case 34:
        inString = true;
        inLiteral = false;
        tokens++;
        break;
      case 91:
      case 123:
        inLiteral = false;
        tokens++;
        depth++;
        if (depth > maxDepth) maxDepth = depth;
        if (depth > depthLimit) return { depth: maxDepth, tokens, tooDeep: true };
        break;
      case 93:
      case 125:
        inLiteral = false;
        depth--;
        break;
      case 44:
      case 58:
      case 32:
      case 9:
      case 10:
      case 13:
        inLiteral = false;
        break;
      default:
        if (!inLiteral) {
          inLiteral = true;
          tokens++;
        }
    }
  }
  return { depth: maxDepth, tokens, tooDeep: false };
}

const typeGrammar = new RegExp(MessageTypePattern);
const hasS2CSpec = (type: string): type is S2CMessageType => Object.hasOwn(S2C_SPECS, type);

/** Types produced by the server itself: a `senderId` on them is a spoof. */
const SERVER_ORIGIN = /^(session\.|ack$|room\.(joined|denied|updated|timelimit\.)|lobby\.(waiting|admitted|rejected|list))/;
/** Client-originated relays (the `relay` flag of the registry): the server stamps `senderId`, `targetPeerId` is the recipient. */
const isRelayType = (type: S2CMessageType): boolean => Object.hasOwn(C2S_SPECS, type) && C2S_SPECS[type as C2SMessageType].relay;

const fail = (code: DecodeFailureCode, type?: string, field?: string): DecodeResult => ({
  ok: false,
  code,
  ...(type !== undefined ? { type } : {}),
  ...(field !== undefined ? { field } : {}),
});

export function decodeFrame(raw: string, ctx: DecodeContext = {}): DecodeResult {
  // stage 1 (global): UTF-8 bytes >= UTF-16 length, so this never rejects a frame inside the budget
  if (raw.length > EnvelopeMaxBytes) return fail('protocol.too_large');
  // stage 2: depth first, on the raw text, so that a "[[[[..." frame never reaches the parser
  const pre = scan(raw, JSONDepthMax);
  if (pre.tooDeep) return fail('protocol.bad_json');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail('protocol.bad_json');
  }
  if (!isRecord(value)) return fail('protocol.invalid_envelope');

  // stage 3: envelope
  const { id, type, timestamp, ackOf, roomId, senderId, targetPeerId } = value;
  if (typeof type !== 'string' || type.length > MessageTypeMaxLen || !typeGrammar.test(type)) return fail('protocol.invalid_envelope', undefined, '/type');
  if (!isUuidV7(id)) return fail('protocol.invalid_envelope', type, '/id');
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0) {
    return fail('protocol.invalid_envelope', type, '/timestamp');
  }
  if (ackOf !== undefined && !isUuidV7(ackOf)) return fail('protocol.invalid_envelope', type, '/ackOf');
  if (senderId !== undefined && !isUuidV7(senderId)) return fail('protocol.invalid_envelope', type, '/senderId');
  if (targetPeerId !== undefined && !isUuidV7(targetPeerId)) return fail('protocol.invalid_envelope', type, '/targetPeerId');
  if (roomId !== undefined && !isRoomId(roomId)) {
    return fail('protocol.invalid_envelope', type, '/roomId');
  }

  // stage 4: known type
  if (!hasS2CSpec(type)) return fail('protocol.unknown_type', type);

  // stage 1 (per type) and 2 (budget of the type)
  const spec = S2C_SPECS[type];
  if (utf8Length(raw) > spec.maxBytes) return fail('protocol.too_large', type);
  if (pre.depth > spec.maxDepth || pre.tokens > spec.maxTokens) return fail('protocol.too_large', type);

  if (type === 'ack' && ackOf === undefined) return fail('protocol.invalid_envelope', type, '/ackOf');

  // stage 5: payload
  const rawPayload = value['payload'];
  const payload = rawPayload === undefined ? {} : rawPayload;
  if (!isRecord(payload)) return fail('protocol.invalid_envelope', type, '/payload');
  const check = S2C_PAYLOAD_CHECKS[type];
  if (check) {
    const bad = check(payload, '/payload');
    if (bad !== null) return fail('protocol.invalid_payload', type, bad);
  }

  // stage 6: identity
  if (SERVER_ORIGIN.test(type) && senderId !== undefined) return fail('protocol.invalid_envelope', type, '/senderId');
  if (isRelayType(type)) {
    if (senderId === undefined) return fail('protocol.invalid_envelope', type, '/senderId');
    const self = ctx.selfPeerId;
    if (self !== null && self !== undefined) {
      if (senderId === self) return fail('protocol.invalid_envelope', type, '/senderId');
      if (targetPeerId !== undefined && targetPeerId !== self) return fail('protocol.invalid_envelope', type, '/targetPeerId');
    }
  }

  // an error code outside the registry (a newer server) degrades to `internal` so that the type stays honest
  let body: Record<string, unknown> = payload;
  if (type === 'session.error' || type === 'ai.error') body = { ...payload, code: normaliseErrorCode(payload['code']) };
  else if (type === 'ack' && isRecord(payload['error'])) {
    body = { ...payload, error: { ...payload['error'], code: normaliseErrorCode(payload['error']['code']) } };
  }

  const msg = {
    id,
    type,
    ...(roomId !== undefined ? { roomId } : {}),
    ...(senderId !== undefined ? { senderId } : {}),
    ...(targetPeerId !== undefined ? { targetPeerId } : {}),
    payload: body,
    timestamp,
    ...(ackOf !== undefined ? { ackOf } : {}),
  } as ServerToClient;
  return { ok: true, msg };
}
