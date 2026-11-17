/**
 * Client-side twin of `IsSafeImageSrc` (backend/internal/protocol/validate.go). The server already refuses unsafe
 * avatars; this is defence in depth, because every peer's browser would otherwise fetch whatever a peer announces.
 * No generated equivalent exists in protocol.gen.ts, so the rule is replicated here and covered by `safeImage.test.ts`:
 *  - the one declared exception to the Go rule: every bracketed IPv6 literal is refused (Go accepts public ones);
 *  - `https:` URL of at most 2048 ASCII characters, no credentials, no backslash, host that is not localhost, not a
 *    non-public IP literal and not a numeric shorthand that browsers expand (`0x7f.1`, `2130706433`);
 *  - or `data:image/(png|jpeg|webp);base64,` of at most 48 KiB whose decoded bytes start with the matching magic
 *    number. SVG and every other scheme are refused.
 */
const URL_MAX = 2048;
const DATA_URL_MAX = 48 << 10;

const PRINTABLE = /^[\x21-\x7e]*$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** `https://` followed by a non-empty authority: WHATWG parsing alone would accept `https:host` and `https:///host`. */
const HTTPS_AUTHORITY = /^https:\/\/[^/?#\\]/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function magicOk(kind: 'png' | 'jpeg' | 'webp', bytes: Uint8Array): boolean {
  const at = (i: number): number => bytes[i] ?? -1;
  const ascii = (from: number, text: string): boolean => Array.from({ length: text.length }, (_, i) => i).every((i) => at(from + i) === text.charCodeAt(i));
  switch (kind) {
    case 'png':
      return at(0) === 0x89 && ascii(1, 'PNG') && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a;
    case 'jpeg':
      return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
    case 'webp':
      return bytes.length >= 12 && ascii(0, 'RIFF') && ascii(8, 'WEBP');
  }
}

function privateIPv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113)
  );
}

function safeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith('[')) return false; // IPv6 literals: refused outright (stricter than the server)
  if (!/^[a-z0-9._-]+$/.test(host)) return false;
  const bare = host.endsWith('.') ? host.slice(0, -1) : host;
  if (bare === '' || bare === 'localhost' || bare.endsWith('.localhost')) return false;
  const v4 = IPV4.exec(bare);
  if (v4) {
    const [a = 0, b = 0, c = 0] = v4.slice(1).map(Number);
    return !privateIPv4(a, b, c);
  }
  // Numeric shorthands (`2130706433`, `0x7f.1`, `127.1`): a host whose labels are all numbers/hex is not a name.
  return !bare.split('.').every((label) => /^(0x[0-9a-f]*|\d+)$/.test(label));
}

export function isSafeImageSrc(src: string): boolean {
  if (src.startsWith('data:')) {
    if (src.length > DATA_URL_MAX || !PRINTABLE.test(src)) return false;
    for (const kind of ['png', 'jpeg', 'webp'] as const) {
      const prefix = `data:image/${kind};base64,`;
      if (!src.startsWith(prefix)) continue;
      try {
        const payload = src.slice(prefix.length);
        if (payload === '' || !BASE64.test(payload)) return false;
        const raw = atob(payload);
        const head = Uint8Array.from(raw.slice(0, 16), (c) => c.charCodeAt(0));
        return raw.length > 0 && magicOk(kind, head);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (src.length > URL_MAX || !PRINTABLE.test(src) || src.includes('\\') || !HTTPS_AUTHORITY.test(src)) return false;
  try {
    const url = new URL(src);
    return url.protocol === 'https:' && url.username === '' && url.password === '' && safeHost(url.hostname);
  } catch {
    return false;
  }
}
