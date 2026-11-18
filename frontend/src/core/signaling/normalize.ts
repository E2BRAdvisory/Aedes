/**
 * Text normalisation of [02] section 2.7: the TypeScript port of `NormalizeText` / `validFileName` of
 * `backend/internal/protocol` (validate.go, file.go). The step order is the contract, keep it identical:
 *
 *  1. reject input longer than 16 UTF-8 bytes per allowed code point (+256) (work bound);
 *  2. reject a lone surrogate (Go: invalid UTF-8);
 *  3. NFC;
 *  4. remove U+0000-U+001F (keeping "\n" and "\t" only when `multiline`), U+007F-U+009F, U+061C, U+200B-U+200F,
 *     U+2028-U+202E, U+2060-U+206F and U+FEFF;
 *  5. NFC again if step 4 removed something;
 *  6. reject a run of more than 30 combining marks (category M) in the NFD form, or a changed number of U+034F;
 *  7. trim Unicode white space (Go `strings.TrimSpace`);
 *  8. reject when the length in code points is above `max` or below `min` (never truncate).
 *
 * Nothing here touches React, stores or the network.
 */
import { codePointLength, utf8Length } from './payloads';

export const TEXT_MAX_LEN = 100_000;
export const COMBINING_RUN_MAX = 30;

export interface NormalizeOptions {
  min?: number;
  max?: number;
  multiline?: boolean;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const COMBINING_RUN = new RegExp(`\\p{M}{${COMBINING_RUN_MAX + 1},}`, 'u');
// Go unicode.IsSpace: \t\n\v\f\r, space, U+0085, U+00A0, U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000
const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const TRIM = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g');

function isStripped(c: number, multiline: boolean): boolean {
  if (c === 0x0a || c === 0x09) return !multiline;
  return (
    c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x061c || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2060 && c <= 0x206f) || c === 0xfeff
  );
}

const count = (s: string, ch: string): number => s.split(ch).length - 1;

/** The normalised text, or `null` when [02] 2.7 rejects it. */
export function normalizeText(input: string, o: NormalizeOptions = {}): string | null {
  const multiline = o.multiline === true;
  const min = o.min ?? 0;
  let max = o.max ?? 0;
  if (max <= 0 || max > TEXT_MAX_LEN) max = TEXT_MAX_LEN;
  if (input.length > max * 16 + 256 || utf8Length(input) > max * 16 + 256) return null;
  if (LONE_SURROGATE.test(input)) return null;
  const joiners = count(input, '͏');
  let s = input.normalize('NFC');
  let stripped = false;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (isStripped(s.charCodeAt(i), multiline)) stripped = true;
    else out += s.charAt(i);
  }
  if (stripped) s = out.normalize('NFC');
  if (COMBINING_RUN.test(s.normalize('NFD')) || count(s, '͏') !== joiners) return null;
  s = s.replace(TRIM, '');
  const n = codePointLength(s);
  if (n > max || n < min) return null;
  return s;
}

const FILE_NAME_FORBIDDEN = '\\/?*|:"<>';

/** `validFileName` (file.go): control and forbidden characters are rejected before normalising; 1..255 code points. */
export function normalizeFileName(name: string): string | null {
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || FILE_NAME_FORBIDDEN.includes(name.charAt(i))) return null;
  }
  return normalizeText(name, { min: 1, max: 255 });
}
