/**
 * URL rules shared with the Go side (`backend/internal/protocol/validate.go`: `parseWebURL`, `safeWebHost`,
 * `IsSafeMediaURL`, `IsSafeImageSrc`, `isRelativeURL`). The test table of `validate_test.go` is ported in `safeUrl.test.ts`.
 *
 * A URL that passes is printable ASCII, has no backslash, no credentials and a plausible PUBLIC host: not localhost, not
 * an IP literal of a private, loopback, link-local, multicast or otherwise non-public range (every IPv4-mapped IPv6
 * literal is refused), not a numeric shorthand that a browser expands to such an address. The WHATWG parser of the
 * runtime does the expansion (`2130706433` becomes `127.0.0.1`), so the checks run on the normalised host. Host names
 * that resolve to private addresses cannot be detected here (same limit as the server).
 */
import { AvatarDataURLMaxLen, URLMaxLen } from './protocol.gen';

const printableAscii = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return false;
  }
  return true;
};

/** Same-origin path reference: one leading "/", printable ASCII, no backslash, at most `URLMaxLen` bytes. */
export function isRelativeUrl(s: string): boolean {
  return s !== '' && s.length <= URLMaxLen && s.startsWith('/') && !s.startsWith('//') && printableAscii(s) && !s.includes('\\');
}

// [address, prefix length] of the ranges Go refuses besides the netip classifiers
const V4_BLOCKED: readonly (readonly [number, number])[] = [
  [0x00000000, 8], // this network (also 0.0.0.0)
  [0x0a000000, 8], // private
  [0x64400000, 10], // CGNAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local
  [0xac100000, 12], // private
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // TEST-NET-1
  [0xc0a80000, 16], // private
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // TEST-NET-2
  [0xcb007100, 24], // TEST-NET-3
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved + broadcast
];

function inV4(n: number, [base, bits]: readonly [number, number]): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((base & mask) >>> 0);
}

function publicV4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const n = (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0;
  return !V4_BLOCKED.some((r) => inV4(n, r));
}

const V6_BLOCKED: readonly (readonly [string, number])[] = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // every IPv4-mapped address
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
  ['ff00::', 8], // multicast
  ['::ffff:0:0:0', 96], // SIIT
];

function parseV6(host: string): number[] | null {
  // `host` is the normalised form of the URL parser: lowercase hex groups, at most one "::", no zone, no embedded dots
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function inV6(g: readonly number[], [base, bits]: readonly [string, number]): boolean {
  const b = parseV6(base);
  if (b === null) return false;
  let left = bits;
  for (let i = 0; i < 8 && left > 0; i++, left -= 16) {
    const bitsHere = Math.min(16, left);
    const mask = (0xffff << (16 - bitsHere)) & 0xffff;
    if (((g[i] ?? 0) & mask) !== ((b[i] ?? 0) & mask)) return false;
  }
  return true;
}

function publicV6(host: string): boolean {
  const g = parseV6(host);
  return g !== null && !V6_BLOCKED.some((r) => inV6(g, r));
}

/** Last host label that a WHATWG parser would read as an IPv4 number ("1abc", "0x", "0x7f"). */
function looksLikeIPv4Number(host: string): boolean {
  const trimmed = host.endsWith('.') ? host.slice(0, -1) : host;
  const last = trimmed.slice(trimmed.lastIndexOf('.') + 1);
  if (last === '') return false;
  if (/^[0-9]/.test(last)) return true;
  return /^0[xX][0-9a-fA-F]*$/.test(last);
}

function parseWebUrl(s: string, schemes: readonly string[]): URL | null {
  if (s.length > URLMaxLen || !printableAscii(s) || s.includes('\\')) return null;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s); // "http:example.com" is opaque for Go and refused here
  if (!m || !schemes.includes((m[1] ?? '').toLowerCase())) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username !== '' || u.password !== '' || u.hostname === '' || rawHostOf(s) === '') return null;
  return u;
}

/** Host as written in the URL (before the parser expands numeric shorthands), lowercase, without port. */
function rawHostOf(s: string): string {
  const rest = s.slice(s.indexOf('://') + 3);
  const authority = rest.split(/[/?#]/, 1)[0] ?? '';
  if (authority.startsWith('[')) return authority.slice(0, authority.indexOf(']') + 1).toLowerCase();
  return (authority.split(':', 1)[0] ?? '').toLowerCase();
}

const CANONICAL_V4 = /^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/;

function safeWebHost(u: URL, raw: string): boolean {
  const written = rawHostOf(raw);
  // a numeric-looking host must be written as canonical dotted decimal: "127.1", "0177.0.0.1", "2130706433" are refused
  if (!written.startsWith('[') && looksLikeIPv4Number(written) && !CANONICAL_V4.test(written)) return false;
  const host = u.hostname.toLowerCase();
  if (host.startsWith('[')) return host.endsWith(']') && publicV6(host.slice(1, -1));
  if (!/^[a-z0-9._-]+$/.test(host)) return false;
  const trimmed = host.endsWith('.') ? host.slice(0, -1) : host;
  if (trimmed === '' || trimmed === 'localhost' || trimmed.endsWith('.localhost')) return false;
  if (/^[0-9.]+$/.test(trimmed) && trimmed.split('.').length === 4) return publicV4(trimmed);
  return !looksLikeIPv4Number(host);
}

/** http(s) URL of a shared medium (`IsSafeMediaURL`). */
export function isSafeMediaUrl(s: string): boolean {
  const u = parseWebUrl(s, ['http', 'https']);
  return u !== null && safeWebHost(u, s);
}

/** https URL with a safe host (the rule of `ChatBody.gifUrl`). */
export function isSafeHttpsUrl(s: string): boolean {
  const u = parseWebUrl(s, ['https']);
  return u !== null && safeWebHost(u, s);
}

const DATA_PREFIXES: readonly { prefix: string; magic: (b: Uint8Array) => boolean }[] = [
  { prefix: 'data:image/png;base64,', magic: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v) },
  { prefix: 'data:image/jpeg;base64,', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    prefix: 'data:image/webp;base64,',
    magic: (b) => b.length >= 12 && [0x52, 0x49, 0x46, 0x46].every((v, i) => b[i] === v) && [0x57, 0x45, 0x42, 0x50].every((v, i) => b[8 + i] === v),
  },
];

/**
 * Avatar source (`IsSafeImageSrc`). Note: `main` has a twin in `frontend/src/features/spatium/safeImage.ts`; this file is
 * the reference version (to be unified at integration).
 */
/** Avatar source (`IsSafeImageSrc`): https URL with a safe host, or a png/jpeg/webp data URL whose bytes carry the magic number. */
export function isSafeImageSrc(s: string): boolean {
  if (s.startsWith('data:')) {
    if (s.length > AvatarDataURLMaxLen || !printableAscii(s)) return false;
    for (const p of DATA_PREFIXES) {
      if (!s.startsWith(p.prefix)) continue;
      const b64 = s.slice(p.prefix.length);
      // standard alphabet, length a multiple of 4, correct padding (as Go's StdEncoding): checked below by re-encoding
      if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return false;
      try {
        const bin = atob(b64);
        if (btoa(bin) !== b64) return false; // non-canonical trailing bits
        const head = new Uint8Array(Math.min(bin.length, 16));
        for (let i = 0; i < head.length; i++) head[i] = bin.charCodeAt(i);
        return bin.length > 0 && p.magic(head);
      } catch {
        return false;
      }
    }
    return false;
  }
  return isSafeHttpsUrl(s);
}
