/**
 * Inbound payload validators of the signaling client (02 section 2.8 stage 7, applied on the receiving side).
 *
 * A `Check` returns `null` when the value is acceptable and the JSON pointer of the first offending field otherwise.
 * Unknown members are ignored (02 section 3.7: additive evolution); only the members the TypeScript contract
 * declares are verified. Limits come from `protocol.gen.ts` constants, never from local literals, except the few the
 * generated file does not export (documented next to their use).
 *
 * Coverage (see `S2C_VALIDATION_LEVEL`): `full` = every declared member is checked (session.*, room.*, lobby.*,
 * moderation.*, webrtc.*, chat.*, ack); `shape` = the payload is a plain JSON object and nothing more. A `shape`
 * type reaches its consumer unverified beyond that: the consumer (store binding, feature) must treat the members
 * defensively. Nothing here touches React, the stores or the network.
 */
import { isRelativeUrl, isSafeHttpsUrl, isSafeImageSrc, isSafeMediaUrl } from './safeUrl';
import {
  APITokenMaxLen,
  AnnotateBoxWidthMax,
  AnnotateBoxWidthMin,
  AnnotateFontSizes,
  AnnotateRotations,
  AnnotateShapeMaxBytes,
  AnnotateShapePointsMax,
  AnnotateStrokePointsMax,
  AnnotateTextMaxLen,
  AnnotateWidthMax,
  AnnotateWidthMin,
  AnnotationIDPattern,
  AvatarDataURLMaxLen,
  BCP47TagPattern,
  Base64URL32Pattern,
  BreakoutIDPattern,
  BreakoutMessageMaxLen,
  BreakoutRoomNameMaxLen,
  BreakoutRoomsMax,
  BreakoutTicketMaxLen,
  ChatEmojiMaxLen,
  ChatRecipientsMax,
  ChatShortcodesMaxLen,
  ChatTextMaxLen,
  CaptionRelayBodyMaxBytes,
  DefaultMessageMaxBytes,
  DenyDetailMaxLen,
  DisplayNameMaxLen,
  ERROR_CODES,
  GeoAccuracyMaxMeters,
  HexColorPattern,
  ICECandidateMaxLen,
  ICEServersMax,
  ICEServerURLsMax,
  ICEUsernameFragMaxLen,
  ICEURLMaxLen,
  MessageTypeMaxLen,
  ModerationReasonMaxLen,
  ObjectIDPattern,
  PollOptionMaxLen,
  PollOptionsMax,
  PollOptionsMin,
  PollQuestionMaxLen,
  PollsPerRoomMax,
  PollVoterNameMaxLen,
  ReconnectAfterMaxMs,
  ReconnectAfterMinMs,
  RecordingTextMaxLen,
  RoomIDForbiddenSequence,
  RoomIDMaxLen,
  RoomIDPattern,
  SDPMaxBytes,
  ShutdownMessageMaxLen,
  URLMaxLen,
  UUIDv7Pattern,
  WbAuthorNameMaxLen,
  WbCoordinateMax,
  WbObjectsMax,
  type AckResultMap,
  type ErrorCode,
  type S2CMessageType,
} from './protocol.gen';

export type Check = (v: unknown, path: string) => string | null;

const uuidV7 = new RegExp(UUIDv7Pattern);
const b64url32 = new RegExp(Base64URL32Pattern);
const b64urlChars = /^[A-Za-z0-9_-]+$/;
const iceUrl = /^(stun|stuns|turn|turns):[^\s]+$/i;
const mainRoom = new RegExp(RoomIDPattern);
const breakoutRoom = new RegExp(BreakoutIDPattern);
const annotationId = new RegExp(AnnotationIDPattern);
const objectId = new RegExp(ObjectIDPattern);
const hexColor = new RegExp(HexColorPattern);
const bcp47 = new RegExp(BCP47TagPattern);
const hex8 = /^[0-9a-f]{8}$/;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const isUuidV7 = (v: unknown): v is string => typeof v === 'string' && uuidV7.test(v);

/** Length in Unicode code points. */
export function codePointLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** UTF-8 byte length without allocating. Lone surrogates count as U+FFFD (3 bytes), like TextEncoder. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// ---- combinators ----------------------------------------------------------------------------------------------

export const any: Check = () => null;

export const str =
  (o: { min?: number; max?: number; bytes?: number; pattern?: RegExp; prefix?: string } = {}): Check =>
  (v, p) => {
    if (typeof v !== 'string') return p;
    if (o.pattern && !o.pattern.test(v)) return p;
    if (o.prefix !== undefined && !v.startsWith(o.prefix)) return p;
    if (o.bytes !== undefined && utf8Length(v) > o.bytes) return p;
    if (o.min !== undefined || o.max !== undefined) {
      const n = codePointLength(v);
      if (o.min !== undefined && n < o.min) return p;
      if (o.max !== undefined && n > o.max) return p;
    }
    return null;
  };

export const num =
  (o: { int?: boolean; min?: number; max?: number } = {}): Check =>
  (v, p) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return p;
    if (o.int === true && !Number.isInteger(v)) return p;
    if (o.min !== undefined && v < o.min) return p;
    if (o.max !== undefined && v > o.max) return p;
    return null;
  };

export const bool: Check = (v, p) => (typeof v === 'boolean' ? null : p);

export const oneOf =
  (...values: readonly string[]): Check =>
  (v, p) =>
    typeof v === 'string' && values.includes(v) ? null : p;

export const arr =
  (item: Check, o: { max?: number; min?: number } = {}): Check =>
  (v, p) => {
    if (!Array.isArray(v)) return p;
    if (o.max !== undefined && v.length > o.max) return p;
    if (o.min !== undefined && v.length < o.min) return p;
    for (let i = 0; i < v.length; i++) {
      const bad = item(v[i], `${p}/${i}`);
      if (bad !== null) return bad;
    }
    return null;
  };

/** An object with required members and optional ones (an optional member that is present must still be valid). */
export const obj =
  (required: Record<string, Check>, optional: Record<string, Check> = {}): Check =>
  (v, p) => {
    if (!isRecord(v)) return p;
    for (const [k, check] of Object.entries(required)) {
      if (!(k in v)) return `${p}/${k}`;
      const bad = check(v[k], `${p}/${k}`);
      if (bad !== null) return bad;
    }
    for (const [k, check] of Object.entries(optional)) {
      if (!(k in v) || v[k] === undefined) continue;
      const bad = check(v[k], `${p}/${k}`);
      if (bad !== null) return bad;
    }
    return null;
  };

/** A plain object whose members are not verified (level `shape`). */
export const shape: Check = (v, p) => (isRecord(v) ? null : p);

const recordOf =
  (value: Check, o: { max: number; keyMax: number }): Check =>
  (v, p) => {
    if (!isRecord(v)) return p;
    const keys = Object.keys(v);
    if (keys.length > o.max) return p;
    for (const k of keys) {
      if (k.length > o.keyMax) return `${p}/${k}`;
      const bad = value(v[k], `${p}/${k}`);
      if (bad !== null) return bad;
    }
    return null;
  };

/** `{enc,iv,ct,kid?}` wrapper of an E2EE-eligible field (02 section 2.6); the sealed form is verified by shape only. */
export function isSealedShape(v: unknown): boolean {
  if (!isRecord(v) || v['enc'] !== 'A256GCM') return false;
  const { iv, ct, kid } = v;
  if (typeof iv !== 'string' || iv.length !== 16 || !b64urlChars.test(iv)) return false;
  if (typeof ct !== 'string' || ct.length < 22 || !b64urlChars.test(ct)) return false;
  return kid === undefined || (typeof kid === 'string' && hex8.test(kid));
}

const sealable =
  (plain: Check, maxBytes: number): Check =>
  (v, p) => {
    if (isRecord(v) && 'enc' in v) {
      if (!isSealedShape(v)) return p;
      return JSON.stringify(v).length > maxBytes ? p : null;
    }
    return plain(v, p);
  };

/** Main room id (`RoomIDPattern`, no ".." and not longer than `RoomIDMaxLen`). */
export const isMainRoomId = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= RoomIDMaxLen && mainRoom.test(v) && !v.includes(RoomIDForbiddenSequence);
/** Main or breakout room id. */
export const isRoomId = (v: unknown): v is string => isMainRoomId(v) || (typeof v === 'string' && breakoutRoom.test(v));

const pred =
  (ok: (v: string) => boolean, o: { max?: number } = {}): Check =>
  (v, p) =>
    typeof v === 'string' && (o.max === undefined || codePointLength(v) <= o.max) && ok(v) ? null : p;

// ---- shared structures --------------------------------------------------------------------------------------

const peerId = str({ pattern: uuidV7 });
const role = oneOf('host', 'presenter', 'guest');
const connection = oneOf('online', 'reconnecting');
const displayName = str({ min: 1, max: DisplayNameMaxLen });
const avatar = pred(isSafeImageSrc, { max: AvatarDataURLMaxLen });
const timeMs = num({ int: true, min: 0 });
const count = num({ int: true, min: 0 });
const language = str({ max: 35, pattern: bcp47 });
const roomIdCheck = pred(isRoomId, { max: 128 });
const mainRoomIdCheck = pred(isMainRoomId);
const mediaUrl = pred(isSafeMediaUrl, { max: URLMaxLen });
const finishReason = oneOf('stop', 'length', 'content_filter');

const mediaFlags = ['hasAudio', 'hasVideo', 'audio', 'video', 'screen', 'hand', 'rec', 'privacy'] as const;
const peerMedia = obj(Object.fromEntries(mediaFlags.map((k) => [k, bool])));
const peerMediaPatch = obj({}, Object.fromEntries(mediaFlags.map((k) => [k, bool])));

const peerInfo = obj(
  { peerId, displayName, role, media: peerMedia, joinedAt: timeMs, connection, authenticated: bool, nameVerified: bool },
  { avatar, client: shape },
);

const roomState = obj(
  { locked: bool, joinLocked: bool, lobbyEnabled: bool, maxParticipants: count, createdAt: timeMs },
  { hostId: peerId, timeLimit: obj({ durationMs: timeMs, endsAt: timeMs, remainingMs: timeMs, reached: bool }) },
);

const iceServer = obj(
  { urls: arr(str({ pattern: iceUrl, max: ICEURLMaxLen }), { max: ICEServerURLsMax, min: 1 }) },
  { username: str({ max: 256 }), credential: str({ max: 256 }) },
);
export const iceConfig: Check = obj({
  servers: arr(iceServer, { max: ICEServersMax }),
  transportPolicy: oneOf('all', 'relay'),
  expiresAt: timeMs,
});

const apiTokenGrant = obj({ apiToken: str({ min: 1, max: APITokenMaxLen }), expiresAt: timeMs });
const protocolVersion = obj({ major: count, minor: count });

const features: Check = (v, p) => {
  if (!isRecord(v)) return p;
  for (const [k, value] of Object.entries(v)) {
    // flags are booleans, structured features (fileTransfer, captions, ai, ...) are objects: nothing else is allowed
    if (typeof value !== 'boolean' && !isRecord(value)) return `${p}/${k}`;
  }
  return null;
};

const limits: Check = (v, p) => {
  if (!isRecord(v)) return p;
  for (const [k, value] of Object.entries(v)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return `${p}/${k}`;
  }
  return null;
};

export const chatBody: Check = (v, p) => {
  const bad = obj(
    { msgId: peerId, text: str({ min: 1, max: ChatTextMaxLen }), kind: oneOf('text', 'gif', 'file_ref', 'ai'), private: bool },
    { replyTo: peerId, gifUrl: pred(isSafeHttpsUrl, { max: URLMaxLen }) },
  )(v, p);
  if (bad !== null || !isRecord(v)) return bad;
  // `gifUrl` goes with kind "gif" and only with it (chat.go)
  if (v['kind'] === 'gif') return typeof v['gifUrl'] === 'string' ? null : `${p}/gifUrl`;
  return 'gifUrl' in v && v['gifUrl'] !== undefined ? `${p}/gifUrl` : null;
};

const lobbyEntry = obj({ peerId, displayName, waitingSince: timeMs, authenticated: bool }, { avatar });

const wbMeta = obj(
  { version: count, objectCount: num({ int: true, min: 0, max: WbObjectsMax }), locked: bool, participantNames: bool, open: bool },
  { bgColor: str({ pattern: hexColor }) },
);

const storedAnnotation = obj({ screenOwnerId: peerId, annotationId: str({ pattern: annotationId }), drawerId: peerId }, {});
const annotationsState = obj({
  disabled: arr(peerId, { max: 256 }),
  shapes: arr(storedAnnotation, { max: 256 * 500 }),
  texts: arr(storedAnnotation, { max: 256 * 200 }),
});

const aiPolicy = obj({
  enabled: bool,
  broadcastAllowed: bool,
  broadcastProviders: arr(obj({ id: str({ max: 64 }), name: str({ max: 128 }), defaultModel: str({ max: 128 }), models: arr(str({ max: 128 }), { max: 512 }) }), { max: 64 }),
  privateAllowed: bool,
  byokAllowed: bool,
});

const breakoutMember = obj({ peerId, displayName: str({ max: PollVoterNameMaxLen }), presenter: bool });
const breakoutState = obj(
  { active: bool, isManager: bool, now: timeMs, isMain: bool, endsAt: timeMs, allowReturn: bool, helpRequested: bool },
  {
    room: obj({ index: num({ int: true, min: -1, max: BreakoutRoomsMax }), name: str({ max: BreakoutRoomNameMaxLen }) }),
    mainMembers: arr(breakoutMember, { max: 256 }),
    rooms: arr(
      obj(
        { index: num({ int: true, min: 0, max: BreakoutRoomsMax }), name: str({ max: BreakoutRoomNameMaxLen }), members: arr(breakoutMember, { max: 256 }) },
        { help: obj({ peerName: str({ max: PollVoterNameMaxLen }), at: timeMs }) },
      ),
      { max: BreakoutRoomsMax },
    ),
  },
);

const playerState = obj({ url: mediaUrl, openedBy: peerId, openedAt: timeMs });
const captionState = obj({ active: bool, language: str({ max: 35 }), engine: oneOf('webspeech', 'whisper'), requestedBy: str({ max: 64 }) });

const pollView = obj(
  {
    id: peerId,
    question: str({ min: 1, max: PollQuestionMaxLen }),
    anonymous: bool,
    open: bool,
    createdAt: timeMs,
    creatorName: str({ max: PollVoterNameMaxLen }),
    isMine: bool,
    myVote: num({ int: true, min: -1, max: PollOptionsMax }),
    totalVotes: count,
    options: arr(obj({ text: str({ max: PollOptionMaxLen }), votes: count }, { voters: arr(str({ max: PollVoterNameMaxLen }), { max: 256 }) }), {
      min: PollOptionsMin,
      max: PollOptionsMax,
    }),
  },
  {},
);
const pollList = obj({ polls: arr(pollView, { max: PollsPerRoomMax }) });

const wbStoredObject = obj({
  objectId: str({ pattern: objectId }),
  object: shape, // a Fabric object or a sealed wrapper: the codec opens it, the whiteboard model sanitises it (core/collab/whiteboard)
  version: count,
  authorId: peerId,
  authorName: str({ max: WbAuthorNameMaxLen }),
});

const wbSnapshotMembers = obj(
  {
    snapshotId: str({ min: 1, max: 64 }),
    version: count,
    part: num({ int: true, min: 1 }),
    parts: num({ int: true, min: 1, max: WbObjectsMax }),
    objects: arr(wbStoredObject, { max: WbObjectsMax }),
  },
  { meta: wbMeta },
);

/** `WbSnapshot.Validate`: numbering, and `meta` in part 1 and only there (the sizes are the frame budget of the type). */
const wbSnapshot: Check = (v, p) => {
  const bad = wbSnapshotMembers(v, p);
  if (bad !== null || !isRecord(v)) return bad;
  const { part, parts } = v as { part: number; parts: number };
  if (part > parts) return `${p}/part`;
  return (part === 1) === (v['meta'] !== undefined) ? null : `${p}/meta`;
};

/** `WbAction.Validate` as the hub emits it: only `bgcolor` and `clear` carry a version (the other actions are not mutations). */
const wbAction: Check = (v, p) => {
  const bad = obj(
    { action: oneOf('bgcolor', 'undo', 'redo', 'clear', 'open', 'close', 'lock', 'unlock', 'participant_names') },
    { version: count, color: str({ pattern: hexColor }), enabled: bool },
  )(v, p);
  if (bad !== null || !isRecord(v)) return bad;
  const has = (k: string): boolean => v[k] !== undefined;
  switch (v['action']) {
    case 'bgcolor':
      if (!has('color')) return `${p}/color`;
      return has('version') ? null : `${p}/version`;
    case 'clear':
      return has('version') ? null : `${p}/version`;
    case 'participant_names':
      return has('enabled') ? null : `${p}/enabled`;
    default:
      return null;
  }
};

const wbCoordinate = num({ min: -WbCoordinateMax, max: WbCoordinateMax });

/** Error code of a frame body outside the registry degrades to `internal` (see `normaliseErrorCode`). */
export function normaliseErrorCode(code: unknown): ErrorCode {
  return ERROR_CODES.find((c) => c === code) ?? 'internal';
}

// ---- annotate.* (P5-T08): twin of backend/internal/protocol/annotate.go -------------------------------------------------
// A body is plaintext (every rule below) or a sealed wrapper (shape and size only: the codec opens it and the plaintext rules
// run again on the opened body, `sealedFields.ts`). Structural members are always plaintext and always checked.

const annotationIdCheck = str({ pattern: annotationId });
const unit = num({ min: 0, max: 1 });
const unitPoint = obj({ x: unit, y: unit });
const unitPoints = (min: number, max: number): Check => arr(unitPoint, { min, max });
const annColor = str({ pattern: hexColor });
const annWidth = num({ min: AnnotateWidthMin, max: AnnotateWidthMax });
/** Absent and 0 are the same width of a stroke (`StrokeBody.Validate`). */
const strokeWidth: Check = (v, p) => (v === 0 ? null : annWidth(v, p));
const oneOfNumbers =
  (values: readonly number[]): Check =>
  (v, p) =>
    typeof v === 'number' && values.includes(v) ? null : p;

const strokeBody = obj({ tool: oneOf('pen', 'vanishing'), points: unitPoints(1, AnnotateStrokePointsMax) }, { color: annColor, width: strokeWidth });
const shapeBody = obj({
  tool: oneOf('pencil', 'highlighter', 'circle', 'rectangle', 'diamond', 'arrow'),
  color: annColor,
  width: annWidth,
  points: unitPoints(2, AnnotateShapePointsMax),
});
const textBodyCheck = (minLen: number): Check =>
  obj({
    text: str({ min: minLen, max: AnnotateTextMaxLen }),
    x: unit,
    y: unit,
    color: annColor,
    fontSize: oneOfNumbers(AnnotateFontSizes),
    bold: bool,
    italic: bool,
    underline: bool,
    strikethrough: bool,
    boxWidth: num({ min: AnnotateBoxWidthMin, max: AnnotateBoxWidthMax }),
    textAlign: oneOf('left', 'center', 'right'),
    backgroundColor: (v, p) => (v === 'transparent' ? null : annColor(v, p)),
    rotation: oneOfNumbers(AnnotateRotations),
  });

/** `GeoPosition` (02 section 5.14): ranges as the hub checks them; altitude, when present, only has to be finite. */
const geoPosition = obj(
  { lat: num({ min: -90, max: 90 }), lon: num({ min: -180, max: 180 }), accuracy: num({ min: 0, max: GeoAccuracyMaxMeters }), timestamp: num({ int: true, min: 0, max: Number.MAX_SAFE_INTEGER }) },
  { altitude: num() },
);
const geoDenyReason = oneOf('denied', 'unavailable', 'timeout');

const annTarget = { screenOwnerId: peerId };
const withDrawer = { drawerId: peerId };
/** `restore` names the drawer: without it the copy cannot be attributed (`ValidateRestore`). */
const annotateChecks = {
  'annotate.stroke': obj({ ...annTarget, stroke: sealable(strokeBody, DefaultMessageMaxBytes), end: bool }, withDrawer),
  'annotate.laser': obj({ ...annTarget, point: sealable(unitPoint, DefaultMessageMaxBytes), end: bool }, withDrawer),
  'annotate.shape.create': obj({ ...annTarget, annotationId: annotationIdCheck, shape: sealable(shapeBody, AnnotateShapeMaxBytes) }, withDrawer),
  'annotate.shape.restore': obj({ ...annTarget, annotationId: annotationIdCheck, shape: sealable(shapeBody, AnnotateShapeMaxBytes), ...withDrawer }),
  'annotate.shape.move': obj({ ...annTarget, annotationId: annotationIdCheck, points: sealable(unitPoints(2, AnnotateShapePointsMax), AnnotateShapeMaxBytes) }),
  'annotate.shape.delete': obj({ ...annTarget, annotationId: annotationIdCheck }),
  'annotate.shape.clear': obj(annTarget, { ...withDrawer, clearAll: bool }),
  'annotate.text.draft': obj({ ...annTarget, annotationId: annotationIdCheck, text: sealable(textBodyCheck(0), DefaultMessageMaxBytes) }, withDrawer),
  'annotate.text.create': obj({ ...annTarget, annotationId: annotationIdCheck, text: sealable(textBodyCheck(1), DefaultMessageMaxBytes) }, withDrawer),
  'annotate.text.restore': obj({ ...annTarget, annotationId: annotationIdCheck, text: sealable(textBodyCheck(1), DefaultMessageMaxBytes), ...withDrawer }),
  'annotate.text.update': obj({ ...annTarget, annotationId: annotationIdCheck, text: sealable(textBodyCheck(1), DefaultMessageMaxBytes) }, withDrawer),
  'annotate.text.move': obj({ ...annTarget, annotationId: annotationIdCheck, pos: sealable(unitPoint, DefaultMessageMaxBytes) }),
  'annotate.text.delete': obj({ ...annTarget, annotationId: annotationIdCheck }),
  'annotate.text.clear': obj(annTarget, { ...withDrawer, clearAll: bool }),
} as const satisfies { readonly [K in S2CMessageType]?: Check };
// ---- end annotate.* validators ---------------------------------------------------------------------------------------

// ---- inbound payload checks by type -------------------------------------------------------------------------

const relayGen = num({ int: true, min: 1, max: 0xffffffff });
const sdp = str({ bytes: SDPMaxBytes, min: 1, prefix: 'v=0' });
const roleMap = recordOf(oneOf('mic', 'cam', 'screen', 'screen-audio'), { max: 16, keyMax: 32 });
const emptyObject = obj({});
const sealedOrObject = (maxBytes: number): Check => sealable(shape, maxBytes);

export const S2C_PAYLOAD_CHECKS: { readonly [K in S2CMessageType]?: Check } = {
  'session.welcome': obj(
    {
      sessionId: peerId,
      peerId,
      resumeToken: str({ pattern: b64url32 }),
      resumeGraceMs: count,
      resumed: bool,
      serverTime: timeMs,
      protocol: protocolVersion,
      server: obj({ version: str({ max: 64 }) }, { node: str({ max: 128 }) }),
      identity: obj(
        { authenticated: bool, kind: oneOf('anonymous', 'host_user', 'oidc', 'peer_jwt'), nameLocked: bool, presenterHint: bool },
        { displayName: str({ max: DisplayNameMaxLen }) },
      ),
      features,
      limits,
      ice: iceConfig,
      heartbeat: obj({
        pingIntervalMs: num({ int: true, min: 1 }),
        clientIdleProbeMs: num({ int: true, min: 1 }),
        clientProbeTimeoutMs: num({ int: true, min: 1 }),
      }),
    },
    { replayTruncated: bool, deprecations: arr(shape, { max: 64 }) },
  ),
  'session.pong': obj({ serverTime: timeMs }),
  'session.error': obj(
    { code: str({ min: 1, max: 64 }), message: str({ max: 1000 }), fatal: bool },
    { refId: str({ max: 64 }), refType: str({ max: MessageTypeMaxLen }), field: str({ max: 256 }), retryAfterMs: timeMs },
  ),
  'session.shutdown': obj({
    reason: oneOf('restart', 'maintenance'),
    message: str({ max: ShutdownMessageMaxLen }),
    reconnectAfterMs: num({ int: true, min: ReconnectAfterMinMs, max: ReconnectAfterMaxMs }),
  }),
  'session.kicked': obj(
    { kind: oneOf('kick', 'ban', 'eject_all', 'duplicate'), banned: bool },
    { by: peerId, byName: str({ max: DisplayNameMaxLen }), reason: str({ max: ModerationReasonMaxLen }) },
  ),
  ack: obj(
    { ok: bool },
    { result: shape, error: obj({ code: str({ min: 1, max: 64 }), message: str({ max: 1000 }) }, { retryAfterMs: timeMs, field: str({ max: 256 }) }) },
  ),

  'room.joined': obj(
    {
      roomId: roomIdCheck,
      mainRoomId: mainRoomIdCheck,
      resumed: bool,
      self: peerInfo,
      peers: arr(peerInfo, { max: 256 }),
      room: roomState,
      ice: iceConfig,
      polls: arr(pollView, { max: PollsPerRoomMax }),
      wb: wbMeta,
      annotations: annotationsState,
      aiPolicy,
      apiToken: apiTokenGrant,
    },
    {
      breakout: breakoutState,
      lobby: arr(lobbyEntry, { max: 1000 }),
      player: playerState,
      captions: captionState,
      recordingNotice: obj({ active: bool }, { text: str({ max: RecordingTextMaxLen }) }),
    },
  ),
  'room.denied': obj(
    { reason: oneOf('unauthorized', 'not_allowed', 'locked', 'join_locked', 'banned', 'full', 'time_limit_reached', 'invalid_room') },
    {
      detail: str({ max: DenyDetailMaxLen }),
      retryAfterMs: timeMs,
      // relative to this origin: an absolute or protocol-relative URL would be an open redirect
      loginUrl: pred(isRelativeUrl, { max: URLMaxLen }),
    },
  ),
  'room.peer.joined': obj({ peer: peerInfo }),
  'room.peer.left': obj({
    peerId,
    reason: oneOf('left', 'timeout', 'kicked', 'banned', 'ejected', 'moved', 'time_limit', 'superseded', 'room_closed'),
  }),
  'room.peer.updated': obj({
    peerId,
    changes: obj({}, { displayName, avatar, role, media: peerMediaPatch, connection }),
  }),
  'room.updated': obj({}, { locked: bool, joinLocked: bool, lobbyEnabled: bool, hostId: peerId, by: peerId, byName: str({ max: DisplayNameMaxLen }) }),
  'room.timelimit.started': obj({ durationMs: timeMs, endsAt: timeMs, remainingMs: timeMs, reached: bool }),
  'room.timelimit.ended': obj({ graceMs: timeMs, disconnectAt: timeMs }),

  'lobby.waiting': obj({ position: num({ int: true, min: 1 }), since: timeMs }),
  'lobby.admitted': obj({}, { by: peerId }),
  'lobby.rejected': obj({ reason: oneOf('rejected', 'timeout', 'room_closed') }, { by: peerId }),
  'lobby.list': obj({ entries: arr(lobbyEntry, { max: 1000 }) }),

  'moderation.mute': emptyObject,
  'moderation.hide': emptyObject,
  'moderation.stop_screen': emptyObject,
  'moderation.noise_suppression': obj({ enabled: bool }),
  'moderation.recording_notice': obj({ active: bool }, { text: str({ max: RecordingTextMaxLen }) }),

  'webrtc.offer': obj({ gen: relayGen, sdp, transceivers: roleMap }, { iceRestart: bool, fpAuth: str({ pattern: b64url32 }) }),
  'webrtc.answer': obj({ gen: relayGen, sdp }, { transceivers: roleMap, fpAuth: str({ pattern: b64url32 }) }),
  'webrtc.ice': obj(
    { gen: relayGen, candidate: str({ max: ICECandidateMaxLen }) },
    { sdpMid: str({ max: 32 }), sdpMLineIndex: num({ int: true, min: 0, max: 65535 }), usernameFragment: str({ max: ICEUsernameFragMaxLen }) },
  ),
  'webrtc.restart': obj({ gen: relayGen, reason: oneOf('ice_failed', 'rebuild', 'resync', 'no_offer', 'fp_mismatch') }),

  'chat.relay': obj({ body: sealable(chatBody, 16 << 10) }, { recipients: arr(peerId, { max: ChatRecipientsMax }) }),
  'chat.room_emoji': obj({ emoji: str({ min: 1, max: ChatEmojiMaxLen }) }, { shortcodes: str({ max: ChatShortcodesMaxLen }) }),

  'caption.request_start': obj({ language, engine: oneOf('webspeech', 'whisper') }),
  'caption.stop': emptyObject,
  'caption.consent': obj({ accepted: bool }),
  'caption.relay': obj({ body: sealedOrObject(CaptionRelayBodyMaxBytes) }),
  // P5-T25: geolocation with consent; the position is plaintext (ranges) or a sealed wrapper (`#clavis`)
  'geo.request': obj({ requestId: peerId }),
  'geo.grant': obj({ requestId: peerId, position: sealable(geoPosition, DefaultMessageMaxBytes) }),
  'geo.deny': obj({ requestId: peerId, reason: geoDenyReason }),

  'wb.snapshot': wbSnapshot,
  'wb.object.upsert': obj({ objectId: str({ pattern: objectId }), version: count, authorId: peerId, authorName: str({ max: WbAuthorNameMaxLen }), object: shape }),
  'wb.object.remove': obj({ objectId: str({ pattern: objectId }), version: count }),
  'wb.pointer': obj({ x: wbCoordinate, y: wbCoordinate, active: bool }),
  'wb.action': wbAction,
  'annotate.permissions': obj({ screenOwnerId: peerId, allowed: bool }),
  ...annotateChecks,
  'player.open': obj({ url: mediaUrl }),
  'player.close': emptyObject,
  'poll.list': pollList,
  'poll.update': obj({ poll: pollView }, { createdBy: str({ max: PollVoterNameMaxLen }), closedBy: str({ max: PollVoterNameMaxLen }) }),
  'poll.deleted': obj({ pollId: peerId, deletedBy: str({ max: 64 }) }),
  'breakout.state': obj({ state: breakoutState }, { reason: oneOf('opened', 'closed', 'timeout', 'idle') }),
  // P5-T11: the order to migrate carries the join ticket of the recipient (a secret: the check names the field, never its value)
  'breakout.move': obj({
    roomId: roomIdCheck,
    roomName: str({ min: 1, max: RoomIDMaxLen }),
    isMain: bool,
    reason: oneOf('host', 'self', 'closed', 'timeout', 'idle'),
    ticket: str({ min: 1, bytes: BreakoutTicketMaxLen }),
    expiresAt: timeMs,
  }),
  'breakout.help': obj({ roomIndex: num({ int: true, min: 0, max: BreakoutRoomsMax - 1 }), roomName: str({ max: BreakoutRoomNameMaxLen }), peerName: str({ max: DisplayNameMaxLen }) }),
  'breakout.ticket': obj({ roomId: roomIdCheck, ticket: str({ min: 1, bytes: BreakoutTicketMaxLen }), expiresAt: timeMs }),
  'breakout.message': obj({ message: str({ min: 1, max: BreakoutMessageMaxLen }), fromName: str({ max: DisplayNameMaxLen }), fromPeerId: peerId }),
  'breakout.warning': obj({ endsAt: timeMs, remainingMs: count }),

  'ai.chunk': obj(
    { requestId: peerId, seq: count, delta: str({}), requestedBy: peerId },
    { requesterName: str({ max: DisplayNameMaxLen }), providerName: str({ max: 128 }), model: str({ max: 128 }), prompt: str({}) },
  ),
  'ai.done': obj(
    { requestId: peerId, finishReason, text: str({}), requestedBy: peerId },
    { usage: obj({ promptTokens: count, completionTokens: count }) },
  ),
  'ai.error': obj({ requestId: peerId, code: str({ min: 1, max: 64 }), message: str({ max: 1000 }), requestedBy: peerId }),
  'ai.policy': aiPolicy,
};

/** Types that still reach their consumer with a payload checked only for being an object (nobody reads them yet). */
export const SHAPE_ONLY_TYPES: readonly S2CMessageType[] = [
  'file.meta',
  'file.abort',
  'file.receive_abort',
];

/** `full` for the types that have member checks, `shape` for the others (payload is a plain object). */
export function validationLevel(type: S2CMessageType): 'full' | 'shape' {
  return S2C_PAYLOAD_CHECKS[type] === undefined ? 'shape' : 'full';
}

const affected = obj({ affected: arr(peerId, { max: 256 }) }, { banned: bool });
const version = obj({ version: count });

/**
 * Checks of `ack.result`. A request type listed here has its result typed (`AckResultMap`); for any other type the
 * result is delivered as `unknown` and the consumer has to validate it.
 */
export const ACK_RESULT_CHECKS = {
  'session.ice_refresh': iceConfig,
  'room.password.check': obj({ locked: bool, ok: bool }),
  'session.token.refresh': apiTokenGrant,
  'chat.relay': obj({ delivered: count }),
  'lobby.accept': obj({ changed: bool }),
  'lobby.reject': obj({ changed: bool }),
  'lobby.accept_all': obj({ count }),
  'lobby.reject_all': obj({ count }),
  'moderation.mute': affected,
  'moderation.hide': affected,
  'moderation.stop_screen': affected,
  'moderation.noise_suppression': affected,
  'moderation.kick': affected,
  'moderation.ban': affected,
  'moderation.eject_all': affected,
  'wb.snapshot.get': obj({ snapshotId: str({ min: 1, max: 64 }), version: count, parts: num({ int: true, min: 1, max: WbObjectsMax }) }),
  'wb.object.upsert': version,
  'wb.object.remove': version,
  'wb.action': version,
  'poll.list': pollList,
  'poll.create': obj({ pollId: peerId }),
  'breakout.state': breakoutState,
  'breakout.open': obj(
    { sessionId: str({ min: 1, max: 64 }), rooms: arr(obj({ index: num({ int: true, min: 0, max: BreakoutRoomsMax - 1 }), name: str({ max: BreakoutRoomNameMaxLen }) }), { min: 1, max: BreakoutRoomsMax }) },
    { skipped: arr(peerId, { max: 256 }) },
  ),
  'breakout.move': obj({ moved: bool }),
  'breakout.broadcast': obj({ delivered: count }),
  'breakout.help': obj({ pending: bool }),
  'translate.request': obj({ text: str({}), targetLanguage: str({ max: 35 }) }),
  'transcribe.request': obj({ text: str({}), language: str({ max: 35 }) }),
  'ai.request': obj({ requestId: peerId, providerId: str({ max: 64 }), model: str({ max: 128 }) }),
} as const satisfies Partial<Record<keyof AckResultMap, Check>>;

export type ValidatedAckType = keyof typeof ACK_RESULT_CHECKS;

export const ackCheckFor = (type: string): Check | undefined =>
  Object.hasOwn(ACK_RESULT_CHECKS, type) ? ACK_RESULT_CHECKS[type as ValidatedAckType] : undefined;
