/**
 * The sealed fields of the relay (02 section 5.1 "E2EE" column, lines 987-1071; 01 section 4.8 line 1061) and the
 * plaintext validation of what a receiver finds after opening one (02 lines 333 and 363-370, 01 line 1067).
 *
 * `slotsOf(type, payload, envelopeId)` lists, for a message, the sealed members with their AAD `kind` and binding:
 *
 *   type                                         member                       kind      binding
 *   chat.relay                                   body                         chat      envelope id (*)
 *   caption.relay                                body                         caption   envelope id
 *   wb.object.upsert / wb.snapshot objects[i]    object                       wb        objectId
 *   annotate.stroke, annotate.laser              stroke / point               annotate  screenOwnerId
 *   annotate.shape.create|restore                shape                        annotate  screenOwnerId:annotationId
 *   annotate.shape.move                          points                       annotate  screenOwnerId:annotationId
 *   annotate.text.draft|create|restore|update    text                         annotate  screenOwnerId:annotationId
 *   annotate.text.move                           pos                          annotate  screenOwnerId:annotationId
 *   room.joined annotations.shapes[i]/texts[i]   shape / text                 annotate  screenOwnerId:annotationId
 *   file.meta                                    meta                         file      transferId
 *   geo.grant                                    position                     geo       requestId
 *
 * (*) 02 line 330 binds chat to `msgId`, but `msgId` lives INSIDE the sealed body, so a receiver cannot know it before
 * opening. The envelope `id` (kept verbatim by relays, 02 line 540) is the only per-message value outside the
 * ciphertext, as for captions: it is used for chat as well. The sealed `msgId` is not required to equal it.
 *
 * Opening failures never throw and never yield partial content. In a room with `#clavis` a field that is NOT sealed
 * is refused as well (a server or peer cannot downgrade a message to plaintext). A list entry that cannot be opened
 * (snapshot objects, replayed annotations) is dropped on its own; any other message is dropped whole.
 */
import {
  AnnotateBoxWidthMax,
  AnnotateBoxWidthMin,
  AnnotateFontSizes,
  AnnotateShapeMaxBytes,
  AnnotateShapePointsMax,
  AnnotateStrokePointsMax,
  AnnotateTextMaxLen,
  AnnotateWidthMax,
  AnnotateWidthMin,
  BCP47TagPattern,
  CaptionRelayBodyMaxBytes,
  ChatRelayBodyMaxBytes,
  ChatTextMaxLen,
  CombiningRunMax,
  DefaultMessageMaxBytes,
  FileMimeMaxLen,
  FileNameMaxLen,
  GeoAccuracyMaxMeters,
  HexColorPattern,
  SpeechTextMaxLen,
  WbNumberMax,
  WbObjectDepthMax,
  WbObjectItemsMax,
  WbObjectMaxBytes,
  WbObjectTokensMax,
  WbTextMaxLen,
  type ClientToServer,
  type GeoPosition,
  type S2CMessageType,
  type ServerToClient,
  type Sealed,
} from './protocol.gen';
import { chatBody, isRecord, isSealedShape } from './payloads';
import { isSafeImageSrc } from './safeUrl';
import type { OpenFailure, OpenResult, SealKind } from '../crypto/clavis';
import type { JsonBudget } from '../crypto/jsonBudget';

/** What a codec needs from the key holder (`ClavisKey` satisfies it structurally, see `core/crypto/clavis.ts`). */
export interface FieldSealer {
  seal(kind: SealKind, bindingId: string, value: unknown, maxWireChars: number): Promise<Sealed>;
  /** `budget` bounds the decrypted text (depth, tokens) before it is parsed. */
  open(kind: SealKind, bindingId: string, field: unknown, maxWireChars: number, budget?: JsonBudget): Promise<OpenResult>;
}

export type FieldFailure = OpenFailure | 'invalid' | 'plaintext' | 'unbound';

/** Notified once per refused field (never carries content or key material). */
export interface FieldFailureInfo {
  readonly reason: FieldFailure;
  readonly type: string;
  readonly senderId: string | undefined;
}

type PlainResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
const fail: PlainResult = { ok: false };
const pass = (value: unknown): PlainResult => ({ ok: true, value });
type Plain = (value: unknown) => PlainResult;

// ---- text and numbers (02 section 2.7, mirror of Go `NormalizeText`) -------------------------------------------------

function isStripped(cp: number, multiline: boolean): boolean {
  if (cp === 0x0a || cp === 0x09) return !multiline;
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff
  );
}

const COMBINING_RUN = new RegExp(`\\p{M}{${String(CombiningRunMax + 1)},}`, 'u');
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** The text pipeline of 02 section 2.7 (NFC, strip, NFC, combining-run bound, trim, length in code points). */
export function normalizeText(s: string, o: { min: number; max: number; multiline: boolean }): string | null {
  if (s.length > o.max * 16 + 256 || LONE_SURROGATE.test(s)) return null;
  let t = s.normalize('NFC');
  const chars = Array.from(t);
  const kept = chars.filter((c) => !isStripped(c.codePointAt(0) ?? 0, o.multiline));
  if (kept.length !== chars.length) t = kept.join('').normalize('NFC');
  if (COMBINING_RUN.test(t.normalize('NFD'))) return null;
  t = t.trim();
  const n = Array.from(t).length;
  return n < o.min || n > o.max ? null : t;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const inRange = (v: unknown, lo: number, hi: number): v is number => isNum(v) && v >= lo && v <= hi;
const isInt = (v: unknown, lo: number, hi: number): v is number => inRange(v, lo, hi) && Number.isInteger(v);
const hexColor = new RegExp(HexColorPattern);
const bcp47 = new RegExp(BCP47TagPattern);

/** Rebuilds a record with exactly `keys` (unknown members are dropped, as the hub does when it re-encodes). */
const pick = (v: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (v[k] !== undefined) out[k] = v[k];
  return out;
};

// ---- plaintext validators ----------------------------------------------------------------------------------------

const plainPoint: Plain = (v) => (isRecord(v) && inRange(v['x'], 0, 1) && inRange(v['y'], 0, 1) ? pass({ x: v['x'], y: v['y'] }) : fail);

const unitPoints =
  (lo: number, hi: number): Plain =>
  (v) => {
    if (!Array.isArray(v) || v.length < lo || v.length > hi) return fail;
    const out: unknown[] = [];
    for (const p of v) {
      const r = plainPoint(p);
      if (!r.ok) return fail;
      out.push(r.value);
    }
    return pass(out);
  };

const plainStroke: Plain = (v) => {
  if (!isRecord(v) || (v['tool'] !== 'pen' && v['tool'] !== 'vanishing')) return fail;
  if (v['color'] !== undefined && (typeof v['color'] !== 'string' || !hexColor.test(v['color']))) return fail;
  if (v['width'] !== undefined && v['width'] !== 0 && !inRange(v['width'], AnnotateWidthMin, AnnotateWidthMax)) return fail;
  const points = unitPoints(1, AnnotateStrokePointsMax)(v['points']);
  return points.ok ? pass({ ...pick(v, ['tool', 'color', 'width']), points: points.value }) : fail;
};

const SHAPE_TOOLS = ['pencil', 'highlighter', 'circle', 'rectangle', 'diamond', 'arrow'];
const plainShape: Plain = (v) => {
  if (!isRecord(v) || typeof v['tool'] !== 'string' || !SHAPE_TOOLS.includes(v['tool'])) return fail;
  if (typeof v['color'] !== 'string' || !hexColor.test(v['color']) || !inRange(v['width'], AnnotateWidthMin, AnnotateWidthMax)) return fail;
  const points = unitPoints(2, AnnotateShapePointsMax)(v['points']);
  return points.ok ? pass({ tool: v['tool'], color: v['color'], width: v['width'], points: points.value }) : fail;
};

const ROTATIONS = [-45, -30, -15, 0, 15, 30, 45];
const textBody =
  (min: number): Plain =>
  (v) => {
    if (!isRecord(v) || typeof v['text'] !== 'string') return fail;
    const text = normalizeText(v['text'], { min, max: AnnotateTextMaxLen, multiline: true });
    if (text === null) return fail;
    if (!inRange(v['x'], 0, 1) || !inRange(v['y'], 0, 1)) return fail;
    if (typeof v['color'] !== 'string' || !hexColor.test(v['color'])) return fail;
    if (typeof v['fontSize'] !== 'number' || !AnnotateFontSizes.includes(v['fontSize'])) return fail;
    for (const k of ['bold', 'italic', 'underline', 'strikethrough']) if (typeof v[k] !== 'boolean') return fail;
    if (!inRange(v['boxWidth'], AnnotateBoxWidthMin, AnnotateBoxWidthMax)) return fail;
    if (v['textAlign'] !== 'left' && v['textAlign'] !== 'center' && v['textAlign'] !== 'right') return fail;
    const bg = v['backgroundColor'];
    if (typeof bg !== 'string' || (bg !== 'transparent' && !hexColor.test(bg))) return fail;
    if (typeof v['rotation'] !== 'number' || !ROTATIONS.includes(v['rotation'])) return fail;
    return pass({ ...pick(v, ['x', 'y', 'color', 'fontSize', 'bold', 'italic', 'underline', 'strikethrough', 'boxWidth', 'textAlign', 'backgroundColor', 'rotation']), text });
  };

const plainSpeech: Plain = (v) => {
  if (!isRecord(v) || typeof v['text'] !== 'string' || typeof v['final'] !== 'boolean') return fail;
  const text = normalizeText(v['text'], { min: 1, max: SpeechTextMaxLen, multiline: true });
  if (text === null || !isInt(v['at'], 0, Number.MAX_SAFE_INTEGER)) return fail;
  if (v['lang'] !== undefined && (typeof v['lang'] !== 'string' || v['lang'].length > 35 || !bcp47.test(v['lang']))) return fail;
  return pass({ text, final: v['final'], ...(v['lang'] !== undefined ? { lang: v['lang'] } : {}), at: v['at'] });
};

const plainChat: Plain = (v) => {
  if (chatBody(v, '') !== null || !isRecord(v) || typeof v['text'] !== 'string') return fail;
  const text = normalizeText(v['text'], { min: 1, max: ChatTextMaxLen, multiline: true });
  return text === null ? fail : pass({ ...pick(v, ['msgId', 'kind', 'private', 'replyTo', 'gifUrl']), text });
};

const FILE_FORBIDDEN = /[\\/?*|:"<>]/;
const plainFileMeta: Plain = (v) => {
  if (!isRecord(v) || typeof v['name'] !== 'string' || typeof v['mime'] !== 'string') return fail;
  // control characters are rejected, not stripped (validFileName)
  // eslint-disable-next-line no-control-regex -- the point is to detect them
  if (FILE_FORBIDDEN.test(v['name']) || /[\u0000-\u001f\u007f-\u009f]/.test(v['name'])) return fail;
  const name = normalizeText(v['name'], { min: 1, max: FileNameMaxLen, multiline: false });
  if (name === null || !isInt(v['size'], 1, Number.MAX_SAFE_INTEGER)) return fail;
  // the configured `features.fileTransfer.maxBytes` is applied by the file feature; this is the hard ceiling
  if (v['mime'].length > FileMimeMaxLen || !/^[\x20-\x7e]*$/.test(v['mime'])) return fail;
  if (v['sha256'] !== undefined && typeof v['sha256'] !== 'boolean') return fail;
  return pass({ name, size: v['size'], mime: v['mime'], ...(v['sha256'] !== undefined ? { sha256: v['sha256'] } : {}) });
};

const plainGeo: Plain = (v) => {
  if (!isRecord(v) || !inRange(v['lat'], -90, 90) || !inRange(v['lon'], -180, 180) || !inRange(v['accuracy'], 0, GeoAccuracyMaxMeters)) return fail;
  if (v['altitude'] !== undefined && !isNum(v['altitude'])) return fail;
  if (!isInt(v['timestamp'], 0, Number.MAX_SAFE_INTEGER)) return fail;
  return pass(pick(v, ['lat', 'lon', 'accuracy', 'altitude', 'timestamp']));
};

// whiteboard object (wb.go: sanitizeWbObject / wbWalker); lists copied from the Go source, which does not generate them
const WB_TYPES = ['rect', 'circle', 'ellipse', 'triangle', 'line', 'polyline', 'polygon', 'path', 'i-text', 'textbox', 'text', 'image', 'group', 'activeSelection'];
const WB_NESTED = [
  'pattern', 'linear', 'radial', 'shadow', 'layoutmanager', 'blend', 'blendcolor', 'blendimage', 'blur', 'brightness', 'colormatrix', 'composed', 'contrast',
  'convolute', 'gamma', 'grayscale', 'huerotation', 'invert', 'mask', 'multiply', 'noise', 'pixelate', 'removecolor', 'resize', 'saturation', 'sepia', 'tint', 'vibrance',
];
const WB_RESERVED = ['wbId', 'wbAuthor', 'wbAuthorId', 'authorId', 'authorName', 'version'];
const LOADABLE = ['javascript:', 'vbscript:', 'data:', 'http:', 'https:', 'file:', 'blob:', '//'];

/** The lists above, for the drift test against `backend/internal/protocol/wb.go`. */
export const WB_LISTS = { types: WB_TYPES, nestedLower: WB_NESTED, reserved: WB_RESERVED, loadable: LOADABLE } as const;

/** `hasLoadableScheme` of wb.go: the first 12 significant characters, case folded, spaces/controls skipped. */
function hasLoadableScheme(s: string): boolean {
  let p = '';
  for (const ch of s) {
    if (p.length >= 12) break;
    const cp = ch.codePointAt(0) ?? 0;
    if (/\s/u.test(ch) || isStripped(cp, true) || cp === 0x7f) continue;
    if (cp >= 0x80) return false;
    p += ch === '\\' ? '/' : ch.toLowerCase();
  }
  return LOADABLE.some((pre) => p.startsWith(pre));
}

const WB_IMAGE_DATA: { prefix: string; magic: (b: Uint8Array) => boolean }[] = [
  { prefix: 'data:image/png;base64,', magic: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x) },
  { prefix: 'data:image/jpeg;base64,', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { prefix: 'data:image/gif;base64,', magic: (b) => 'GIF8'.split('').every((c, i) => b[i] === c.charCodeAt(0)) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61 },
  { prefix: 'data:image/webp;base64,', magic: (b) => 'RIFF'.split('').every((c, i) => b[i] === c.charCodeAt(0)) && 'WEBP'.split('').every((c, i) => b[8 + i] === c.charCodeAt(0)) },
];

function isSafeWbImageSrc(s: string): boolean {
  if (s.startsWith('data:')) {
    for (const p of WB_IMAGE_DATA) {
      if (!s.startsWith(p.prefix)) continue;
      const payload = s.slice(p.prefix.length);
      if (payload.length < 16 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return false;
      try {
        const bin = atob(payload.slice(0, 16));
        return p.magic(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
      } catch {
        return false;
      }
    }
    return false;
  }
  return isSafeImageSrc(s);
}

interface Walk {
  items: number;
}

/** Keys that could reach the prototype chain: dropped from whiteboard objects, and every key is defined as an own data property. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const own = (o: Record<string, unknown>, k: string, v: unknown): void => {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
};

function wbObject(m: Record<string, unknown>, fabric: boolean, w: Walk): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const type = m['type'];
  if (fabric) {
    if (typeof type !== 'string' || !WB_TYPES.includes(type)) return null;
  } else if (type !== undefined && (typeof type !== 'string' || !(WB_TYPES.includes(type) || WB_NESTED.includes(type.toLowerCase())))) {
    return null;
  }
  for (const k of Object.keys(m).sort()) {
    if (WB_RESERVED.includes(k) || UNSAFE_KEYS.has(k)) continue; // stripped, not an error
    const val = m[k];
    switch (k) {
      case 'src':
      case 'source':
        if (typeof val !== 'string' || !isSafeWbImageSrc(val)) return null;
        own(out, k, val);
        continue;
      case 'text':
        if (typeof val === 'string') {
          const text = normalizeText(val, { min: 0, max: WbTextMaxLen, multiline: true });
          if (text === null) return null;
          own(out, k, text);
          continue;
        }
        if (fabric) return null;
        break;
      case 'path':
      case 'points':
        if (isRecord(val) && k === 'path') {
          if (val['type'] !== 'path') return null;
          const nested = wbObject(val, true, w);
          if (nested === null) return null;
          own(out, k, nested);
          continue;
        }
        if (Array.isArray(val)) {
          w.items += val.length;
          if (w.items > WbObjectItemsMax) return null;
        }
        break;
      case 'objects':
        if (Array.isArray(val)) {
          const kids: unknown[] = [];
          for (const el of val) {
            if (!isRecord(el)) return null;
            const kid = wbObject(el, true, w);
            if (kid === null) return null;
            kids.push(kid);
          }
          own(out, k, kids);
          continue;
        }
        if (fabric) return null;
        break;
      case 'clipPath':
        if (val === null) {
          own(out, k, null);
          continue;
        }
        if (!isRecord(val)) return null;
        {
          const clip = wbObject(val, true, w);
          if (clip === null) return null;
          own(out, k, clip);
        }
        continue;
    }
    const v = wbValue(val, w);
    if (!v.ok) return null;
    own(out, k, v.value);
  }
  return out;
}

function wbValue(val: unknown, w: Walk): PlainResult {
  if (typeof val === 'string') return Array.from(val).length > WbTextMaxLen || hasLoadableScheme(val) ? fail : pass(val);
  if (typeof val === 'number') return Number.isFinite(val) && Math.abs(val) <= WbNumberMax ? pass(val) : fail;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const el of val) {
      const r = wbValue(el, w);
      if (!r.ok) return fail;
      out.push(r.value);
    }
    return pass(out);
  }
  if (isRecord(val)) {
    const o = wbObject(val, false, w);
    return o === null ? fail : pass(o);
  }
  return pass(val); // boolean, null
}

const plainWbObject: Plain = (v) => {
  if (!isRecord(v)) return fail;
  const o = wbObject(v, true, { items: 0 });
  return o === null ? fail : pass(o);
};

/**
 * The plaintext rules of a whiteboard object (the receiving side of 02 section 5.10, twin of `sanitizeWbObject` in wb.go):
 * a sanitised copy, or `null` when the object is refused. Shared with `core/collab/whiteboard/sanitize.ts` (P5-T05) so that
 * the codec, the model and the sender apply one and the same verdict.
 */
export function sanitizeWbPlain(value: unknown): Record<string, unknown> | null {
  const r = plainWbObject(value);
  return r.ok ? (r.value as Record<string, unknown>) : null;
}

/**
 * The receiving-side rules of a `GeoPosition` (02 section 5.14, twin of `GeoPosition.Validate`): a copy with only the declared members,
 * or `null`. Used on the position of a `geo.grant` whether it was sealed (the codec already applied it) or plaintext (a room without `#clavis`).
 */
export function sanitizeGeoPosition(value: unknown): GeoPosition | null {
  const r = plainGeo(value);
  return r.ok ? (r.value as GeoPosition) : null;
}

// ---- structure limits of the opened JSON ------------------------------------------------------------------------

/** Nesting depth of the plaintext of a sealed body other than a whiteboard object (body, array, point). */
const BODY_DEPTH_MAX = 8;
/** Tokens of an annotation envelope (`AnnotateShapeTokensMax`, which also covers every smaller body). */
const BODY_TOKENS_MAX = 12_000;

// ---- slots -----------------------------------------------------------------------------------------------------

type Path = readonly (string | number)[];

export interface SealedSlot {
  readonly path: Path;
  readonly kind: SealKind;
  readonly binding: string | null;
  readonly plain: Plain;
  /** Limit of the sealed field as transmitted (the wrapper's JSON length), the one of its type. */
  readonly maxWireChars: number;
  readonly depthMax: number;
  readonly tokensMax: number;
  /** A member of a list: a failure removes the entry instead of the message. */
  readonly listPath: Path | null;
  /**
   * The message is delivered even when the field cannot be used, with the field made inert: a ciphertext that did not open
   * stays the (still sealed) wrapper, anything else (plaintext in a room with a key, a body that breaks the plaintext
   * rules) becomes `{}`, so nothing of it is readable. The consumer sees an unreadable entry with a valid version, author
   * and id, instead of a frame that never arrived (a hole in the version sequence of the whiteboard).
   */
  readonly opaqueOnFailure: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const get = (root: unknown, path: Path): unknown => {
  let cur: unknown = root;
  for (const k of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
};

const SMALL = DefaultMessageMaxBytes;
const slot = (path: Path, kind: SealKind, binding: string | null, plain: Plain, maxWireChars: number, listPath: Path | null = null, opaqueOnFailure = false): SealedSlot => ({
  path,
  kind,
  binding,
  plain,
  maxWireChars,
  depthMax: kind === 'wb' ? WbObjectDepthMax : BODY_DEPTH_MAX,
  tokensMax: kind === 'wb' ? WbObjectTokensMax : BODY_TOKENS_MAX,
  listPath,
  opaqueOnFailure,
});

const annId = (p: Record<string, unknown>): string | null => {
  const owner = str(p['screenOwnerId']);
  const id = str(p['annotationId']);
  return owner !== null && id !== null ? `${owner}:${id}` : null;
};

/** Sealed members of a message, `null` for a type without any. `envelopeId` is the `id` of the envelope. */
export function slotsOf(type: string, payload: Record<string, unknown>, envelopeId: string): readonly SealedSlot[] | null {
  switch (type) {
    case 'chat.relay':
      return [slot(['body'], 'chat', envelopeId, plainChat, ChatRelayBodyMaxBytes)];
    case 'caption.relay':
      return [slot(['body'], 'caption', envelopeId, plainSpeech, CaptionRelayBodyMaxBytes)];
    case 'wb.object.upsert':
      return [slot(['object'], 'wb', str(payload['objectId']), plainWbObject, WbObjectMaxBytes, null, true)];
    case 'wb.snapshot': {
      const objects = payload['objects'];
      if (!Array.isArray(objects)) return [];
      return objects.map((o: unknown, i) => slot(['objects', i, 'object'], 'wb', isRecord(o) ? str(o['objectId']) : null, plainWbObject, WbObjectMaxBytes, ['objects'], true));
    }
    case 'annotate.stroke':
      return [slot(['stroke'], 'annotate', str(payload['screenOwnerId']), plainStroke, SMALL)];
    case 'annotate.laser':
      return [slot(['point'], 'annotate', str(payload['screenOwnerId']), plainPoint, SMALL)];
    case 'annotate.shape.create':
    case 'annotate.shape.restore':
      return [slot(['shape'], 'annotate', annId(payload), plainShape, AnnotateShapeMaxBytes)];
    case 'annotate.shape.move':
      return [slot(['points'], 'annotate', annId(payload), unitPoints(2, AnnotateShapePointsMax), AnnotateShapeMaxBytes)];
    case 'annotate.text.draft':
      return [slot(['text'], 'annotate', annId(payload), textBody(0), SMALL)];
    case 'annotate.text.create':
    case 'annotate.text.restore':
    case 'annotate.text.update':
      return [slot(['text'], 'annotate', annId(payload), textBody(1), SMALL)];
    case 'annotate.text.move':
      return [slot(['pos'], 'annotate', annId(payload), plainPoint, SMALL)];
    case 'file.meta':
      return [slot(['meta'], 'file', str(payload['transferId']), plainFileMeta, SMALL)];
    case 'geo.grant':
      return [slot(['position'], 'geo', str(payload['requestId']), plainGeo, SMALL)];
    case 'room.joined': {
      const annotations = payload['annotations'];
      if (!isRecord(annotations)) return null;
      const out: SealedSlot[] = [];
      const shapes = annotations['shapes'];
      if (Array.isArray(shapes)) {
        shapes.forEach((s: unknown, i) => out.push(slot(['annotations', 'shapes', i, 'shape'], 'annotate', isRecord(s) ? annId(s) : null, plainShape, AnnotateShapeMaxBytes, ['annotations', 'shapes'])));
      }
      const texts = annotations['texts'];
      if (Array.isArray(texts)) {
        texts.forEach((s: unknown, i) => out.push(slot(['annotations', 'texts', i, 'text'], 'annotate', isRecord(s) ? annId(s) : null, textBody(1), SMALL, ['annotations', 'texts'])));
      }
      return out;
    }
    default:
      return null;
  }
}

/** Copy of `root` with the member at `path` replaced (only the objects along the path are copied). */
function setIn(root: Record<string, unknown>, path: Path, value: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return root;
  const copy: Record<string | number, unknown> = Array.isArray(root) ? ([...root] as unknown as Record<number, unknown>) : { ...root };
  copy[head] = rest.length === 0 ? value : setIn(copy[head] as Record<string, unknown>, rest, value);
  return copy;
}

const isSealedField = (v: unknown): boolean => isRecord(v) && v['enc'] !== undefined;

/** The plaintext values that `openMessage` produced from a sealed field (and nothing else). */
const openedByCodec = new WeakSet<object>();

/**
 * Was this value produced by opening a sealed field? A consumer in a room with `#clavis` that must never show what was not
 * opened (a server can put plaintext anywhere) asks this about every object it is about to draw.
 */
export function wasOpenedByCodec(value: unknown): boolean {
  return typeof value === 'object' && value !== null && openedByCodec.has(value);
}

// ---- the codec hook ----------------------------------------------------------------------------------------------

export interface SealingOptions {
  /** Called once per refused field with the reason; never with content. Must not throw. */
  onFailure?: (info: FieldFailureInfo) => void;
}

/** Seals the members of an outbound frame. Throws (nothing is sent) when a member cannot be sealed. */
export async function sealFrame(frame: ClientToServer, sealer: FieldSealer): Promise<ClientToServer> {
  const payload = frame.payload as unknown as Record<string, unknown>;
  const slots = slotsOf(frame.type, payload, frame.id);
  if (slots === null || slots.length === 0) return frame;
  let next = payload;
  for (const s of slots) {
    if (s.binding === null) throw new Error(`${frame.type}: no binding id for the sealed field`);
    const value = get(next, s.path);
    if (value === undefined) throw new Error(`${frame.type}: sealed field missing`);
    if (isSealedField(value)) throw new Error(`${frame.type}: field already sealed`);
    next = setIn(next, s.path, await sealer.seal(s.kind, s.binding, value, s.maxWireChars));
  }
  return { ...frame, payload: next } as unknown as ClientToServer;
}

/**
 * Opens the members of an inbound message. `null` = drop it (the reason went to `onFailure`). Plaintext in a sealed
 * member, a wrong key, a failed tag, a body that breaks the plaintext rules: all drop, nothing partial is returned.
 */
export async function openMessage(msg: ServerToClient, sealer: FieldSealer, opts: SealingOptions = {}): Promise<ServerToClient | null> {
  const type: S2CMessageType = msg.type;
  const payload = msg.payload as unknown as Record<string, unknown>;
  const slots = slotsOf(type, payload, msg.id);
  if (slots === null || slots.length === 0) return msg;
  const report = (reason: FieldFailure): void => {
    try {
      opts.onFailure?.({ reason, type, senderId: msg.senderId });
    } catch {
      // a listener must not break the pipeline
    }
  };
  let next = payload;
  const dropped = new Map<string, number[]>(); // list path -> indexes of the entries to remove
  for (const s of slots) {
    const index = s.listPath !== null ? (s.path[s.listPath.length] as number) : -1;
    const drop = (reason: FieldFailure, opened = false): boolean => {
      report(reason);
      if (s.opaqueOnFailure && s.binding !== null) {
        // only a well-formed wrapper may stay (it is ciphertext); anything that merely LOOKS sealed (an `enc` member and a readable
        // body) is replaced, or a hostile server could have plaintext shown as content
        const field = get(payload, s.path);
        next = setIn(next, s.path, opened && isSealedShape(field) ? field : {});
        return false;
      }
      if (s.listPath === null) return true;
      const key = s.listPath.join('/');
      dropped.set(key, [...(dropped.get(key) ?? []), index]);
      return false;
    };
    const field = get(payload, s.path);
    if (s.binding === null) {
      if (drop('unbound')) return null;
      continue;
    }
    if (!isSealedField(field)) {
      if (drop('plaintext')) return null;
      continue;
    }
    const opened = await sealer.open(s.kind, s.binding, field, s.maxWireChars, { depthMax: s.depthMax, tokensMax: s.tokensMax });
    if (!opened.ok) {
      if (drop(opened.reason, true)) return null;
      continue;
    }
    const checked = s.plain(opened.value);
    if (!checked.ok) {
      if (drop('invalid')) return null;
      continue;
    }
    if (typeof checked.value === 'object' && checked.value !== null) openedByCodec.add(checked.value);
    next = setIn(next, s.path, checked.value);
  }
  for (const [key, indexes] of dropped) {
    const path = key.split('/');
    const list = get(next, path);
    if (Array.isArray(list)) next = setIn(next, path, list.filter((_, i) => !indexes.includes(i)));
  }
  return { ...msg, payload: next } as unknown as ServerToClient;
}

// ---- P5-T08: the plaintext rules of the annotation bodies, for the annotation model -------------------------------------

export type AnnotationBodyKind = 'point' | 'points' | 'stroke' | 'shape' | 'text' | 'draft';

const ANNOTATION_RULES: Readonly<Record<AnnotationBodyKind, Plain>> = {
  point: plainPoint,
  points: unitPoints(2, AnnotateShapePointsMax),
  stroke: plainStroke,
  shape: plainShape,
  text: textBody(1),
  draft: textBody(0),
};

/**
 * The receiving-side rules of 02 section 5.11 (twin of `backend/internal/protocol/annotate.go`) applied to a body that is
 * about to enter the annotation model: a sanitised copy (only the declared members, text normalised) or `null`. The model
 * calls it on every body, sealed-and-opened or plaintext, so the codec and the model share one verdict.
 */
export function sanitizeAnnotationBody(kind: AnnotationBodyKind, value: unknown): unknown {
  const r = ANNOTATION_RULES[kind](value);
  return r.ok ? r.value : null;
}
