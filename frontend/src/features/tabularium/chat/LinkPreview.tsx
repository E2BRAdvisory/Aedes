import { useI18n } from '../../../i18n/react';
import { LinkIcon } from '../../../ui/icons';

export type LinkKind = 'image' | 'video' | 'audio' | 'link';

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i;
const VIDEO = /\.(mp4|m4v|webm|ogv|mov)$/i;
const AUDIO = /\.(mp3|ogg|oga|wav|m4a|aac|flac|opus)$/i;

/** What a link points at, by the extension of its path. Nothing is requested to find out. */
export function linkKind(href: string): LinkKind {
  try {
    const path = new URL(href).pathname;
    if (IMAGE.test(path)) return 'image';
    if (VIDEO.test(path)) return 'video';
    if (AUDIO.test(path)) return 'audio';
  } catch {
    // not a URL: a plain link
  }
  return 'link';
}

/** The host of a link (the part a reader should check before opening it); empty when it is not a URL. */
export function linkHost(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return '';
  }
}

export interface LinkPreviewProps {
  href: string;
  /** The text the author gave it (the alt of an image). */
  label?: string | undefined;
}

/**
 * The stand-in for a remote image, video or file in a message: what it is, where it lives and a link to open it in a new tab. The
 * address is NEVER requested from here: a preview would tell its host who reads the chat (and the CSP forbids third-party media anyway).
 */
export function LinkPreview({ href, label }: LinkPreviewProps) {
  const { t } = useI18n();
  const kind = linkKind(href);
  let kindText: string;
  switch (kind) {
    case 'image':
      kindText = t('Image', { ns: 'labels' });
      break;
    case 'video':
      kindText = t('Video', { ns: 'labels' });
      break;
    case 'audio':
      kindText = t('Audio', { ns: 'labels' });
      break;
    case 'link':
      kindText = t('Link', { ns: 'labels' });
      break;
  }
  const text = label !== undefined && label.trim() !== '' ? label.trim() : kindText;
  return (
    <span className="ae-chat__image" data-kind={kind}>
      <LinkIcon size={14} aria-hidden="true" />
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="ae-chat__link" title={href}>
        {text}
      </a>
      <span className="ae-chat__host">{linkHost(href)}</span>
    </span>
  );
}
