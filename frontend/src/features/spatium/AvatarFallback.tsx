import { useState } from 'react';

import { BrandMark } from '../../ui/BrandMark';
import { isSafeImageSrc } from './safeImage';

export interface AvatarFallbackProps {
  /** Display name of the peer: shown only as text (initials), never interpreted as markup. */
  name: string;
  /** Avatar announced by the peer. Used only when it passes `isSafeImageSrc`; otherwise (or on a load error) initials. */
  avatar?: string | null;
}

/** Unpaired UTF-16 surrogates (a split emoji) are not characters; control and format characters (bidi overrides, ZWSP...) draw nothing useful. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL = /\p{Cc}/gu;
/** U+200D (zero-width joiner) is kept: composed emoji need it. */
const FORMAT_EXCEPT_ZWJ = /(?!\u200D)\p{Cf}/gu;

/** Grapheme clusters of `text` (`Intl.Segmenter`); code points where the API is missing. */
function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/** Up to two initials, by grapheme (a ZWJ emoji or a letter with combining marks is never cut apart). */
export function initialsOf(name: string): string {
  const words = name
    .replace(LONE_SURROGATE, '')
    .replace(CONTROL, ' ')
    .replace(FORMAT_EXCEPT_ZWJ, '')
    .normalize('NFC')
    .split(/[\s._-]+/u)
    .filter((w) => w !== '');
  const first = words[0];
  if (first === undefined) return '?';
  const head = graphemes(first)[0] ?? '?';
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  const tail = last === undefined ? '' : (graphemes(last)[0] ?? '');
  return (head + tail).toLocaleUpperCase();
}

/**
 * What a tile shows while the camera is off: the Aedes symbol as a faint watermark (0.1) behind a circle with the initials, or the
 * peer's (safe) avatar. Purely decorative for assistive technology: the tile's own label carries the name.
 */
export function AvatarFallback({ name, avatar = null }: AvatarFallbackProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = avatar !== null && avatar !== failed && isSafeImageSrc(avatar);
  return (
    <div className="sp-avatar" aria-hidden="true" data-testid="sp-avatar">
      <BrandMark className="sp-avatar__mark" />
      {showImage ? (
        <img
          className="sp-avatar__image"
          src={avatar}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => {
            setFailed(avatar);
          }}
        />
      ) : (
        <span className="sp-avatar__initials">{initialsOf(name)}</span>
      )}
    </div>
  );
}
