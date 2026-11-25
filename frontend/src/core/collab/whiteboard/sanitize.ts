/**
 * Client-side sanitiser of whiteboard objects (02 section 5.10 "Plaintext object validation", R3 of 05).
 *
 * One verdict on both sides of the wire: the rules themselves are the ones of `sealedFields.ts` (`sanitizeWbPlain`, the
 * twin of `sanitizeWbObject` in `backend/internal/protocol/wb.go`, kept aligned by the drift test of the codec and by the
 * parity vectors of `sanitize.test.ts`). What this module adds is what only the client needs:
 *
 *  - the shape limits of the server scan (depth 16, 100 000 tokens) applied BEFORE the rules, so that nothing proportional to
 *    a hostile object is walked;
 *  - the `type` of every object normalised to what the hub accepts (Fabric 6 serialises `Rect`, `IText`, `ActiveSelection`...:
 *    lower case at every depth, with the two names whose canonical form is not plain lower case: `i-text` and
 *    `activeSelection`);
 *  - the size limit of the object as transmitted (512 KiB, `WbObjectMaxBytes`; a room with `#clavis` has less: the sealed
 *    wrapper must fit the same limit, see `sealedObjectBudget`);
 *  - on the way out only (`prepareObject`): `blob:` image sources become data URLs and an object over the limit gets its
 *    images reduced before the upsert (the bitmap work is an injected function: this module has no canvas).
 *
 * `text` is the one member allowed to hold a link; every other string that starts with a loadable scheme is refused by the
 * shared rules. Nothing here touches React, the network or the stores.
 */
import { isRecord, utf8Length } from '../../signaling/payloads';
import { ObjectIDPattern, SealedTagBytes, WbObjectDepthMax, WbObjectMaxBytes, WbObjectTokensMax } from '../../signaling/protocol.gen';
import { sanitizeWbPlain, WB_LISTS } from '../../signaling/sealedFields';

/** A sanitised Fabric object: an own-property copy that nobody else holds. */
export type WbBody = Readonly<Record<string, unknown>>;

export type SanitizeFailCode =
  /** Not an object, a rule of 02 section 5.10 broken, or not JSON at all. */
  | 'invalid'
  /** Depth or token limit of the server scan. */
  | 'too_complex'
  /** Over the size limit of the object as transmitted (and not reducible). */
  | 'too_large'
  /** A `blob:` image that cannot be read, or no way to read it. */
  | 'image_unreadable';

export type SanitizeResult =
  | { readonly ok: true; readonly body: WbBody; /** UTF-8 bytes of the object as transmitted. */ readonly bytes: number }
  | { readonly ok: false; readonly code: SanitizeFailCode; readonly reason: string };

const fail = (code: SanitizeFailCode, reason: string): SanitizeResult => ({ ok: false, code, reason });

/**
 * Largest plaintext object (UTF-8 bytes of its JSON) whose sealed form (`#clavis`) still fits `WbObjectMaxBytes`: the wrapper is
 * `{enc, iv, ct, kid}` with `ct` = base64url of (plaintext + tag), plus 80 characters of fixed members (`ClavisKey.seal`).
 */
export function sealedObjectBudget(): number {
  return Math.floor(((WbObjectMaxBytes - 80) * 3) / 4) - SealedTagBytes - 3;
}

/** The size limit of an object for a room: the stored limit, or what leaves room for the sealing. */
export function objectBudget(sealed: boolean): number {
  return sealed ? sealedObjectBudget() : WbObjectMaxBytes;
}

// ---- type names ------------------------------------------------------------------------------------------------------

/** lower case -> the name the hub accepts for a Fabric object (`i-text`, `activeSelection` are not plain lower case). */
const FABRIC_TYPES: ReadonlyMap<string, string> = new Map([
  ...WB_LISTS.types.map((t): [string, string] => [t.toLowerCase(), t]),
  ['itext', 'i-text'],
]);

const setOwn = (o: Record<string, unknown>, k: string, v: unknown): void => {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
};

/**
 * `value` with every `type` lower-cased (a Fabric object: the canonical name of the hub). Copy on write: a container is
 * cloned only when something below it changes, so an object that is already canonical (everything the hub sends) comes
 * back as it is and the caller's data is never modified. Call it after the shape check (depth is bounded there).
 */
function normaliseTypes(value: unknown, fabric: boolean): unknown {
  if (Array.isArray(value)) return mapArray(value, (el) => normaliseTypes(el, false));
  if (!isRecord(value)) return value;
  const changes: [string, unknown][] = [];
  const t = value['type'];
  if (typeof t === 'string') {
    const lower = t.toLowerCase();
    const canonical = fabric ? (FABRIC_TYPES.get(lower) ?? t) : lower;
    if (canonical !== t) changes.push(['type', canonical]);
  }
  for (const k of Object.keys(value)) {
    const v = value[k];
    let n: unknown;
    if (k === 'objects' && Array.isArray(v)) n = mapArray(v, (el) => normaliseTypes(el, true));
    else if ((k === 'clipPath' || k === 'path') && isRecord(v)) n = normaliseTypes(v, true);
    else n = normaliseTypes(v, false);
    if (n !== v) changes.push([k, n]);
  }
  if (changes.length === 0) return value;
  const out: Record<string, unknown> = { ...value };
  for (const [k, v] of changes) setOwn(out, k, v);
  return out;
}

/** `array` with `fn` applied to its elements; the same array when no element changed. */
function mapArray(array: readonly unknown[], fn: (el: unknown) => unknown): unknown[] | readonly unknown[] {
  let out: unknown[] | undefined;
  for (let i = 0; i < array.length; i++) {
    const el = array[i];
    const n = fn(el);
    if (n === el) continue;
    out ??= array.slice();
    out[i] = n;
  }
  return out ?? array;
}

// ---- shape ---------------------------------------------------------------------------------------------------------

/** Depth and token count with the counting of the server scan (`scanJSONShape`): keys, strings, numbers, literals, openers. */
function shapeOf(value: unknown, depth: number, acc: { tokens: number }): boolean {
  if (typeof value === 'object' && value !== null) {
    if (depth > WbObjectDepthMax) return false;
    acc.tokens++;
    if (Array.isArray(value)) {
      for (const el of value) if (!shapeOf(el, depth + 1, acc)) return false;
    } else {
      for (const k of Object.keys(value)) {
        acc.tokens++; // the key
        if (!shapeOf((value as Record<string, unknown>)[k], depth + 1, acc)) return false;
      }
    }
  } else {
    acc.tokens++;
  }
  return acc.tokens <= WbObjectTokensMax;
}

/** The JSON value of `input` (what `JSON.stringify` would send), or `null` when it cannot be one (cycle, BigInt, throwing getter). */
function toTree(input: unknown): Record<string, unknown> | null {
  try {
    const text = JSON.stringify(input) as string | undefined;
    if (text === undefined) return null;
    const tree = JSON.parse(text) as unknown;
    return isRecord(tree) ? tree : null;
  } catch {
    return null;
  }
}

const withinShape = (tree: Record<string, unknown>): boolean => shapeOf(tree, 1, { tokens: 0 });

/** Every rule of the hub except the size and the shape, on a tree whose types are already normalised. */
function checkRules(tree: Record<string, unknown>): { body: Record<string, unknown> } | { code: SanitizeFailCode; reason: string } {
  const body = sanitizeWbPlain(tree);
  return body === null ? { code: 'invalid', reason: 'object refused by the whiteboard rules' } : { body };
}

const byteLength = (body: WbBody): number => utf8Length(JSON.stringify(body));

function sized(body: WbBody, bytes: number, maxBytes: number): SanitizeResult {
  return bytes > maxBytes ? fail('too_large', `object of ${String(bytes)} bytes over the limit of ${String(maxBytes)}`) : { ok: true, body, bytes };
}

// ---- inbound -------------------------------------------------------------------------------------------------------

export interface SanitizeOptions {
  /** Size limit of the object as transmitted; default `WbObjectMaxBytes`. */
  maxBytes?: number;
}

export type ReceivedResult = { readonly ok: true; readonly body: WbBody } | { readonly ok: false; readonly code: SanitizeFailCode; readonly reason: string };

/**
 * Admission of an object that arrived from the network (a decoded JSON tree; it is never modified): shape and the same rules
 * as the hub, NOT the size. The size of what the hub accepted was fixed on the bytes it received (<= 512 KiB) and the frame
 * limit of the decoder bounds what reaches us; measuring the parsed tree again would disagree with the hub (a number such as
 * `1e15` is longer once re-serialised as `1000000000000000`). A refused object never reaches the model as drawable content.
 */
export function sanitizeReceived(tree: unknown): ReceivedResult {
  if (!isRecord(tree)) return fail('invalid', 'object expected');
  if (!withinShape(tree)) return fail('too_complex', 'object too deep or with too many tokens');
  const normal = normaliseTypes(tree, true);
  if (!isRecord(normal)) return fail('invalid', 'object expected');
  const checked = checkRules(normal);
  return 'code' in checked ? fail(checked.code, checked.reason) : { ok: true, body: checked.body };
}

/** `sanitizeReceived` plus a size limit on the re-serialised object (default `WbObjectMaxBytes`): the check for what WE produce. */
export function sanitizeInbound(tree: unknown, options: SanitizeOptions = {}): SanitizeResult {
  const r = sanitizeReceived(tree);
  return r.ok ? sized(r.body, byteLength(r.body), options.maxBytes ?? WbObjectMaxBytes) : r;
}

// ---- outbound ------------------------------------------------------------------------------------------------------

/** What `reduceImage` is asked: a data URL to shrink to at most `maxChars` characters, and the natural size of the bitmap. */
export interface ReduceRequest {
  readonly src: string;
  readonly maxChars: number;
  readonly width: number;
  readonly height: number;
}
/** A smaller data URL and the pixel size of its bitmap (the object is rescaled so that it keeps its size on the board). */
export interface ReducedImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

export interface PrepareOptions extends SanitizeOptions {
  /** Reads a `blob:` URL into a data URL (`null` = cannot). Without it a `blob:` source is refused. */
  blobToDataUrl?: (src: string) => Promise<string | null>;
  /** Shrinks an image so that the object fits (canvas work, injected). Without it an oversized object is refused. */
  reduceImage?: (request: ReduceRequest) => Promise<ReducedImage | null>;
}

/** The most rounds of image reduction for one object (one per image is the normal case). */
export const REDUCE_ROUNDS_MAX = 8;
/** Below this many characters left for an image there is no point in trying. */
const MIN_IMAGE_CHARS = 2048;

interface ImageRef {
  readonly record: Record<string, unknown>;
  readonly src: string;
}

function* records(value: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (depth > WbObjectDepthMax + 1) return;
  if (Array.isArray(value)) {
    for (const el of value) yield* records(el, depth + 1);
  } else if (isRecord(value)) {
    yield value;
    for (const k of Object.keys(value)) yield* records(value[k], depth + 1);
  }
}

const isBlobUrl = (s: string): boolean => /^\s*blob:/i.test(s);

/** The `src` of every image of the tree that is a data URL, largest first. */
function dataImages(tree: Record<string, unknown>): ImageRef[] {
  const out: ImageRef[] = [];
  for (const record of records(tree)) {
    const src = record['src'];
    if (record['type'] === 'image' && typeof src === 'string' && src.startsWith('data:')) out.push({ record, src });
  }
  return out.sort((a, b) => b.src.length - a.src.length);
}

/** An injected function that throws (also synchronously) or rejects counts as "could not": `null`, never an exception. */
const attempt = <T>(fn: () => Promise<T>): Promise<T | null> => Promise.resolve().then(fn).catch(() => null);

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** An image whose bitmap shrinks by `rx` x `ry` keeps its size on the board when its scale grows by the same factors. */
function applyReduction(record: Record<string, unknown>, reduced: ReducedImage): void {
  const { width, height } = record;
  record['src'] = reduced.src;
  if (!positive(width) || !positive(height) || !positive(reduced.width) || !positive(reduced.height)) return;
  const rx = reduced.width / width;
  const ry = reduced.height / height;
  record['width'] = reduced.width;
  record['height'] = reduced.height;
  const sx = record['scaleX'];
  const sy = record['scaleY'];
  record['scaleX'] = (typeof sx === 'number' && Number.isFinite(sx) ? sx : 1) / rx;
  record['scaleY'] = (typeof sy === 'number' && Number.isFinite(sy) ? sy : 1) / ry;
  const cx = record['cropX'];
  const cy = record['cropY'];
  if (typeof cx === 'number' && Number.isFinite(cx)) record['cropX'] = cx * rx;
  if (typeof cy === 'number' && Number.isFinite(cy)) record['cropY'] = cy * ry;
}

/**
 * Makes a local object ready for `wb.object.upsert`: JSON value of what the canvas serialised, types normalised, `blob:`
 * images read into data URLs, every rule of the hub applied, and, when the object is over the limit, its images reduced
 * (largest first, until it fits or nothing more can be done). The input is never modified.
 */
export async function prepareObject(input: unknown, options: PrepareOptions = {}): Promise<SanitizeResult> {
  const maxBytes = options.maxBytes ?? WbObjectMaxBytes;
  const parsed = toTree(input);
  if (parsed === null) return fail('invalid', 'object is not JSON');
  if (!withinShape(parsed)) return fail('too_complex', 'object too deep or with too many tokens');
  const tree = normaliseTypes(parsed, true);
  if (!isRecord(tree)) return fail('invalid', 'object is not JSON');

  for (const record of records(tree)) {
    for (const key of ['src', 'source']) {
      const v = record[key];
      if (typeof v !== 'string' || !isBlobUrl(v)) continue;
      const read = options.blobToDataUrl;
      const data = read ? await attempt(() => read(v.trim())) : null;
      if (data === null) return fail('image_unreadable', 'a blob image could not be read');
      record[key] = data;
    }
  }

  for (let round = 0; ; round++) {
    const checked = checkRules(tree);
    if ('code' in checked) return fail(checked.code, checked.reason);
    const total = byteLength(checked.body);
    const result = sized(checked.body, total, maxBytes);
    if (result.ok || !options.reduceImage || round >= REDUCE_ROUNDS_MAX) return result;

    const largest = dataImages(tree)[0];
    if (largest === undefined) return result;
    const target = maxBytes - (total - largest.src.length) - 1024;
    if (target < MIN_IMAGE_CHARS) return result;
    const width = largest.record['width'];
    const height = largest.record['height'];
    const reduce = options.reduceImage;
    const reduced = await attempt(() => reduce({ src: largest.src, maxChars: target, width: positive(width) ? width : 0, height: positive(height) ? height : 0 }));
    if (reduced === null || reduced.src.length >= largest.src.length) return result;
    applyReduction(largest.record, reduced);
  }
}

// ---- ids -----------------------------------------------------------------------------------------------------------

/** `objectId` grammar of 02 section 5.10 (`ObjectIDPattern`, at most 200 characters). */
export const OBJECT_ID_RE = new RegExp(ObjectIDPattern);

export const isObjectId = (v: unknown): v is string => typeof v === 'string' && OBJECT_ID_RE.test(v);
