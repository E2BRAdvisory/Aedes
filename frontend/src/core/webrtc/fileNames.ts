/**
 * File names and types of peers are untrusted. `DataChannelMux` already NFC-normalises and rejects separators and controls
 * (`normalizeFileName`); this module is the second line, applied before a name is shown or used for a download
 * (and by the sender to make a local name acceptable to the receivers' validator).
 */
import { FileMimeMaxLen, FileNameMaxLen } from '../signaling/protocol.gen';

/** UTF-8 byte budget of a saved name (file systems cap a name at 255 bytes; the headroom keeps `.crswap`-like suffixes legal). */
export const SAFE_NAME_MAX_BYTES = 200;
export const FALLBACK_NAME = 'file';

/** Windows device names (reserved with or without an extension). */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// eslint-disable-next-line no-control-regex -- the point is to remove them
const STRIP = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;
const FORBIDDEN = /[\\/?*|:"<>]/g;

/**
 * Extensions the UI flags: a double click on them may run code. Lower case, last extension only (`report.pdf.exe` -> `exe`).
 * Deliberately a list, not a promise of safety: the flag is a hint, saving is still the user's decision.
 */
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'cpl', 'dll', 'lnk', 'reg', 'hta', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'jar', 'apk', 'ipa', 'dmg',
  'pkg', 'app', 'command', 'sh', 'bash', 'zsh', 'run', 'bin', 'deb', 'rpm', 'appimage', 'msix', 'appx', 'iso', 'img', 'docm', 'xlsm', 'pptm', 'svg', 'html', 'htm',
]);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || dot === name.length - 1 ? '' : name.slice(dot + 1).toLowerCase();
}

export function isExecutableName(name: string): boolean {
  return EXECUTABLE_EXTENSIONS.has(extensionOf(name));
}

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

function clampBytes(s: string, max: number): string {
  let out = '';
  let used = 0;
  for (const ch of s) {
    const n = utf8(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return out;
}

/**
 * Makes `raw` safe as a download name: no separators or characters Windows forbids, no controls, bidi overrides or
 * zero-width characters, no leading dot (hidden file) or trailing dot/space, no reserved device name, at most
 * `SAFE_NAME_MAX_BYTES` bytes with the extension kept, never empty. Idempotent.
 */
export function sanitizeFileName(raw: string): string {
  let s = raw.normalize('NFC').replace(STRIP, '').replace(FORBIDDEN, '_');
  s = s.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');
  if (s === '') return FALLBACK_NAME;
  const dot = s.lastIndexOf('.');
  let base = dot > 0 ? s.slice(0, dot) : s;
  let ext = dot > 0 ? s.slice(dot) : '';
  if (utf8(ext) > 16) {
    base = s;
    ext = '';
  }
  base = clampBytes(base, SAFE_NAME_MAX_BYTES - utf8(ext)).replace(/[.\s]+$/u, '');
  if (base === '') base = FALLBACK_NAME;
  // Windows reserves the device name before the FIRST dot, in any case, ignoring spaces before that dot (con.tar.gz, NUL .txt)
  if (RESERVED.test(s.split('.')[0]?.replace(/\s+$/u, '') ?? '')) base = `_${base}`;
  const out = `${base}${ext}`;
  return Array.from(out).length > FileNameMaxLen ? FALLBACK_NAME : out;
}

/** A declared MIME type, kept only as an informational string: printable ASCII, bounded, otherwise empty. Never used as a Blob type. */
export function sanitizeMime(raw: string): string {
  return raw.length <= FileMimeMaxLen && /^[\x20-\x7e]*$/.test(raw) ? raw : '';
}
