/**
 * `#clavis` relay encryption (01 section 4.8, rows "Key material" to "Never", lines 1050-1066; 02 section 2.6, lines
 * 322-339). WebCrypto only; no React, no store, no network.
 *
 *  - Fragment: `#clavis=<base64url(32 random bytes)>` (`Base64URL32Pattern`, canonical form only). `readClavisFragment`
 *    reads `location.hash` once, removes the `clavis` member from the address bar with `history.replaceState` BEFORE it
 *    does anything else, and keeps the key bytes in the closure of the returned `ClavisKey` and in `sessionStorage`
 *    (survives a reload of the tab; never `localStorage`). A malformed fragment is dropped and reported as `invalid`.
 *  - Derivation (01 line 1059, 02 line 328): `K_relay = HKDF-SHA256(ikm=clavis, salt=UTF-8(mainRoomId),
 *    info="aedes/v1/relay", L=32)` imported as a NON-extractable AES-256-GCM key; `K_fp` = the same with
 *    `info="aedes/v1/dtls-fp"` as a non-extractable HMAC-SHA-256 key. `mainRoomId` is the room of the URL: breakout
 *    sub-rooms reuse the key.
 *  - Fingerprint (01 line 1060, 02 line 334): `SHA-256(K_relay)[0..8]` shown as four hex groups; `kid` = its first 4
 *    bytes as 8 lowercase hex characters. To hash `K_relay` its 32 bytes exist for the length of one `deriveBits`
 *    call; they are zeroed right after the key is imported (the stored key is not extractable).
 *  - Sealing (02 lines 329-331): AES-256-GCM, 96-bit random IV per message (never reused: the last IVs are remembered
 *    and a repeated draw is discarded), 128-bit tag, wire form `{enc:"A256GCM", iv, ct (ciphertext || tag), kid}` with
 *    unpadded base64url. AAD = UTF-8 of `aedes/v1|<kind>|<mainRoomId>|<bindingId>`: a sealed value moved to another
 *    kind, room or binding does not open.
 *  - Volume: with random 96-bit IVs the collision risk of AES-GCM stays negligible only below about 2^32 messages per
 *    key; a room key is meant for one meeting (create a new room to rotate it), far below that.
 *  - `#clavis` and the derived keys never leave this module: no log, no message, no error text, no DOM attribute.
 */
import { withinJsonBudget, type JsonBudget } from './jsonBudget';
import { Base64URL32Pattern, SealedAlgorithm, SealedIVBytes, SealedKIDLen, SealedTagBytes, type Sealed } from '../signaling/protocol.gen';

/** Name of the fragment member and prefix of the `sessionStorage` entry (`aedes.clavis.<mainRoomId>`). */
export const CLAVIS_FRAGMENT_KEY = 'clavis';
export const CLAVIS_STORAGE_PREFIX = 'aedes.clavis.';
export const INFO_RELAY = 'aedes/v1/relay';
export const INFO_FP = 'aedes/v1/dtls-fp';
export const AAD_PREFIX = 'aedes/v1';
export const CLAVIS_KEY_BYTES = 32;

/** The eligible fields of 02 section 5.1 (E2EE column), by AAD `kind`. */
export type SealKind = 'chat' | 'caption' | 'wb' | 'annotate' | 'file' | 'geo';

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

// ---- base64url -------------------------------------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function b64urlEncode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63) + B64.charAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] ?? 0) << 16;
    out += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63);
  } else if (rest === 2) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8);
    out += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63);
  }
  return out;
}

/** Strict, unpadded, canonical base64url (trailing bits zero, like Go's `RawURLEncoding.Strict()`); `null` otherwise. */
export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> | null {
  if (s.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < s.length; i++) {
    acc = (acc << 6) | B64.indexOf(s.charAt(i));
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 255;
      acc &= (1 << bits) - 1;
    }
  }
  return acc === 0 ? out : null; // leftover bits must be zero
}

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** AAD of a sealed field (02 line 330). */
export function aadFor(kind: SealKind, mainRoomId: string, bindingId: string): Uint8Array<ArrayBuffer> {
  return utf8(`${AAD_PREFIX}|${kind}|${mainRoomId}|${bindingId}`);
}

// ---- fragment --------------------------------------------------------------------------------------------------

const CLAVIS_RE = new RegExp(Base64URL32Pattern);

/** Bytes of a `clavis` value when it is 43 canonical base64url characters; `null` otherwise. */
export function parseClavisValue(value: string): Uint8Array<ArrayBuffer> | null {
  if (!CLAVIS_RE.test(value)) return null;
  const bytes = b64urlDecode(value);
  return bytes !== null && bytes.length === CLAVIS_KEY_BYTES ? bytes : null;
}

export interface FragmentEnv {
  location: Pick<Location, 'hash' | 'pathname' | 'search'>;
  history: Pick<History, 'replaceState' | 'state'>;
  /** `sessionStorage` (or `null` when the browser refuses it). */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

export type FragmentOutcome =
  /** No `clavis` in the fragment and nothing stored for this room: no E2EE. */
  | { readonly status: 'absent' }
  /** The fragment carried a `clavis` that is not 32 canonical base64url bytes: ignored (the room works without E2EE). */
  | { readonly status: 'invalid' }
  | { readonly status: 'ok'; readonly bytes: Uint8Array<ArrayBuffer>; readonly source: 'fragment' | 'session'; readonly persisted: boolean };

function safeStorage<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null; // storage disabled or full: the key then lives only in memory
  }
}

/** Keeps the key in `sessionStorage` (never `localStorage`) so that it survives a reload or a login round trip. */
export function storeClavis(storage: FragmentEnv['storage'], mainRoomId: string, bytes: Uint8Array): boolean {
  if (storage === null) return false;
  return safeStorage(() => {
    storage.setItem(`${CLAVIS_STORAGE_PREFIX}${mainRoomId}`, b64urlEncode(bytes));
    return true;
  }) === true;
}

/**
 * Reads the fragment once and removes the `clavis` member from the address bar (other members stay). The removal
 * happens first, before parsing and before the key is used anywhere. With no `clavis` in the fragment the entry kept
 * in `sessionStorage` for `mainRoomId` is used (a reload of the tab). A fragment key always replaces the stored one.
 */
export function readClavisFragment(env: FragmentEnv, mainRoomId: string | null): FragmentOutcome {
  const rawHash = env.location.hash;
  const params = new URLSearchParams(rawHash.startsWith('#') ? rawHash.slice(1) : rawHash);
  const value = params.get(CLAVIS_FRAGMENT_KEY);
  if (value !== null) {
    params.delete(CLAVIS_FRAGMENT_KEY);
    const rest = params.toString();
    // first action: the key leaves the address bar (screen sharing, screenshots, history entries of the tab)
    env.history.replaceState(env.history.state, '', `${env.location.pathname}${env.location.search}${rest === '' ? '' : `#${rest}`}`);
    if (mainRoomId === null) return { status: 'invalid' };
    const bytes = parseClavisValue(value);
    if (bytes === null) return { status: 'invalid' };
    return { status: 'ok', bytes, source: 'fragment', persisted: storeClavis(env.storage, mainRoomId, bytes) };
  }
  if (mainRoomId === null || env.storage === null) return { status: 'absent' };
  const storage = env.storage;
  const stored = safeStorage(() => storage.getItem(`${CLAVIS_STORAGE_PREFIX}${mainRoomId}`));
  if (stored === null) return { status: 'absent' };
  const bytes = parseClavisValue(stored);
  if (bytes === null) {
    safeStorage(() => { storage.removeItem(`${CLAVIS_STORAGE_PREFIX}${mainRoomId}`); });
    return { status: 'absent' };
  }
  return { status: 'ok', bytes, source: 'session', persisted: true };
}

// ---- keys, seal, open --------------------------------------------------------------------------------------------

export type OpenFailure =
  /** Not a well-formed wrapper (algorithm, IV, ciphertext, kid) or the plaintext is not JSON. */
  | 'malformed'
  /** `kid` differs from ours: the sender uses another room key ("different key" badge). */
  | 'other_key'
  /** Same `kid` but the tag does not verify: tampered, moved to another kind/room/binding, or a kid collision. */
  | 'authentication'
  /** Wrapper over the size limit of its field. */
  | 'too_large';

export type OpenResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: OpenFailure };

export interface ClavisDeps {
  subtle?: SubtleCrypto;
  /** Fills the array with random bytes (default `crypto.getRandomValues`). */
  random?: (bytes: Uint8Array<ArrayBuffer>) => void;
}

/** How many recent IVs are remembered to refuse a repeated draw (a broken RNG must never reuse a nonce). */
const IV_MEMORY = 4096;

/**
 * The room key material of one tab: derived keys plus the bytes kept for "copy link". Created with `ClavisKey.derive`.
 * Nothing here is serialisable on purpose; the UI gets only `fingerprint`/`kid`.
 */
export class ClavisKey {
  readonly mainRoomId: string;
  /** First 4 bytes of the fingerprint as 8 lowercase hex characters (02 line 330). */
  readonly kid: string;
  /** `a1b2 c3d4 e5f6 0718` (02 line 334). */
  readonly fingerprint: string;

  readonly #raw: Uint8Array<ArrayBuffer>;
  readonly #relay: CryptoKey;
  readonly #fp: CryptoKey;
  readonly #subtle: SubtleCrypto;
  readonly #random: (bytes: Uint8Array<ArrayBuffer>) => void;
  readonly #recentIvs = new Set<string>();

  private constructor(raw: Uint8Array<ArrayBuffer>, mainRoomId: string, relay: CryptoKey, fp: CryptoKey, fingerprintBytes: Uint8Array, deps: Required<ClavisDeps>) {
    this.#raw = raw;
    this.mainRoomId = mainRoomId;
    this.#relay = relay;
    this.#fp = fp;
    this.#subtle = deps.subtle;
    this.#random = deps.random;
    const hex = toHex(fingerprintBytes.subarray(0, 8));
    this.fingerprint = `${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)} ${hex.slice(12, 16)}`;
    this.kid = hex.slice(0, SealedKIDLen);
  }

  /** `raw` is copied; the caller may (and should) wipe its own copy. */
  static async derive(raw: Uint8Array, mainRoomId: string, deps: ClavisDeps = {}): Promise<ClavisKey> {
    if (raw.length !== CLAVIS_KEY_BYTES) throw new Error('clavis: key must be 32 bytes');
    const d: Required<ClavisDeps> = {
      subtle: deps.subtle ?? crypto.subtle,
      random: deps.random ?? ((b) => crypto.getRandomValues(b)),
    };
    const own = new Uint8Array(raw);
    const ikm = await d.subtle.importKey('raw', own, 'HKDF', false, ['deriveBits', 'deriveKey']);
    const salt = utf8(mainRoomId);
    const relayBits = new Uint8Array(await d.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(INFO_RELAY) }, ikm, 256));
    let relay: CryptoKey;
    let fingerprintBytes: Uint8Array;
    try {
      fingerprintBytes = new Uint8Array(await d.subtle.digest('SHA-256', relayBits));
      relay = await d.subtle.importKey('raw', relayBits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    } finally {
      relayBits.fill(0);
    }
    const fp = await d.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(INFO_FP) }, ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
    return new ClavisKey(own, mainRoomId, relay, fp, fingerprintBytes, d);
  }

  /** `#clavis=<key>` for "copy link" / invites (01 line 1058); only the caller that builds a link should use it. */
  shareFragment(): string {
    return `#${CLAVIS_FRAGMENT_KEY}=${b64urlEncode(this.#raw)}`;
  }

  /** Releases nothing secret that could be wiped from a CryptoKey; zeroes the raw bytes kept for the link. */
  dispose(): void {
    this.#raw.fill(0);
    this.#recentIvs.clear();
  }

  private freshIv(): Uint8Array<ArrayBuffer> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const iv = new Uint8Array(SealedIVBytes);
      this.#random(iv);
      const text = b64urlEncode(iv);
      if (this.#recentIvs.has(text)) continue;
      this.#recentIvs.add(text);
      if (this.#recentIvs.size > IV_MEMORY) {
        const oldest = this.#recentIvs.values().next();
        if (oldest.done !== true) this.#recentIvs.delete(oldest.value);
      }
      return iv;
    }
    throw new Error('clavis: random source repeats nonces');
  }

  /**
   * Seals `value` (JSON) for `kind`/`bindingId`. Throws when the wrapper would exceed `maxWireChars` (the JSON length
   * of the sealed field, the limit of its type) so the caller never sends something the server must refuse.
   */
  async seal(kind: SealKind, bindingId: string, value: unknown, maxWireChars: number): Promise<Sealed> {
    const text = JSON.stringify(value) as string | undefined; // undefined for a function or undefined value
    if (text === undefined) throw new Error('clavis: nothing to seal');
    const plain = utf8(text);
    // wrapper = fixed members + base64url of (plain + tag); refuse before encrypting
    const ctChars = Math.ceil(((plain.length + SealedTagBytes) * 4) / 3);
    if (ctChars + 80 > maxWireChars) throw new Error('clavis: sealed field over the size limit');
    const iv = this.freshIv();
    const ct = new Uint8Array(await this.#subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadFor(kind, this.mainRoomId, bindingId), tagLength: 128 }, this.#relay, plain));
    const sealed: Sealed = { enc: SealedAlgorithm, iv: b64urlEncode(iv), ct: b64urlEncode(ct), kid: this.kid };
    if (JSON.stringify(sealed).length > maxWireChars) throw new Error('clavis: sealed field over the size limit');
    return sealed;
  }

  /** Never throws: every failure is a reason. The plaintext is returned only after the tag verified and the JSON parsed. */
  async open(kind: SealKind, bindingId: string, field: unknown, maxWireChars: number, budget?: JsonBudget): Promise<OpenResult> {
    try {
      const parsed = parseSealed(field);
      if (parsed === null) return { ok: false, reason: 'malformed' };
      if (JSON.stringify(parsed.sealed).length > maxWireChars) return { ok: false, reason: 'too_large' };
      if (parsed.sealed.kid !== undefined && parsed.sealed.kid !== this.kid) return { ok: false, reason: 'other_key' };
      let plain: Uint8Array;
      try {
        plain = new Uint8Array(await this.#subtle.decrypt({ name: 'AES-GCM', iv: parsed.iv, additionalData: aadFor(kind, this.mainRoomId, bindingId), tagLength: 128 }, this.#relay, parsed.ct));
      } catch {
        return { ok: false, reason: 'authentication' };
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      // size, depth and token budget on the decrypted TEXT, before JSON.parse allocates anything
      if (budget !== undefined && !withinJsonBudget(text, budget.depthMax, budget.tokensMax)) return { ok: false, reason: 'too_large' };
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch {
        return { ok: false, reason: 'malformed' };
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }

  /** `base64url(HMAC-SHA256(K_fp, data))` (02 line 335). */
  async signFingerprint(data: Uint8Array<ArrayBuffer>): Promise<string> {
    return b64urlEncode(new Uint8Array(await this.#subtle.sign('HMAC', this.#fp, data)));
  }

  /** Constant-time check through `crypto.subtle.verify` (never a string comparison of tags). */
  async verifyFingerprint(tag: string, data: Uint8Array<ArrayBuffer>): Promise<boolean> {
    const bytes = b64urlDecode(tag);
    if (bytes === null || bytes.length !== 32) return false;
    try {
      return await this.#subtle.verify('HMAC', this.#fp, bytes, data);
    } catch {
      return false;
    }
  }
}

/** Shape check of the wrapper (the mirror of Go `Sealed.Validate`): enc, 12-byte IV, ct >= one tag, optional 8 hex kid. */
export function parseSealed(field: unknown): { sealed: Sealed; iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer> } | null {
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return null;
  const f = field as Record<string, unknown>;
  if (f['enc'] !== SealedAlgorithm || typeof f['iv'] !== 'string' || typeof f['ct'] !== 'string') return null;
  const kid = f['kid'];
  if (kid !== undefined && (typeof kid !== 'string' || !/^[0-9a-f]{8}$/.test(kid))) return null;
  const iv = b64urlDecode(f['iv']);
  const ct = b64urlDecode(f['ct']);
  if (iv === null || iv.length !== SealedIVBytes || ct === null || ct.length < SealedTagBytes) return null;
  const sealed: Sealed = { enc: SealedAlgorithm, iv: f['iv'], ct: f['ct'], ...(kid !== undefined ? { kid } : {}) };
  return { sealed, iv, ct };
}
