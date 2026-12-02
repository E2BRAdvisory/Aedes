import { memo, useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

import { useButtonFlag } from '../../../app/features';
import { useI18n, type UseI18n } from '../../../i18n/react';
import { Button } from '../../../ui/Button';
import { usePlayerSharingAvailable, resolvePlayerSource, shareVideoFromChat } from '../../player';
import { LinkPreview } from './LinkPreview';
import { DISALLOWED_ELEMENTS, SANITIZE_SCHEMA, hasCodeFence, safeLinkUrl } from './markdown';
import { useCodeHighlighter } from './useCodeHighlighter';

const VIDEO_EXTENSION = /\.(mp4|m4v|webm|ogv|mov)$/i;

/**
 * Whether a link is worth a "Share this video" button: a YouTube or Vimeo link, an audio file, or a video file by its extension.
 * The player accepts any public https address as "direct media", but an arbitrary web page in a chat is not a video.
 */
export function isShareableMedia(href: string): boolean {
  const source = resolvePlayerSource(href);
  if (source.kind === 'youtube' || source.kind === 'vimeo' || source.kind === 'audio') return true;
  if (source.kind !== 'video') return false;
  try {
    return VIDEO_EXTENSION.test(new URL(source.url).pathname);
  } catch {
    return false;
  }
}

const REMARK_PLUGINS = [[remarkGfm, { singleTilde: false }]] as const;

export interface MarkdownBodyProps {
  /** Markdown source of the message (another participant's text: it is rendered through `react-markdown` + `rehype-sanitize`). */
  text: string;
  /** P5-T26: keep headings (all shown as level 4 under the panel's own heading). A chat message never has them; the meeting summary does. */
  headings?: boolean | undefined;
}

const HEADING_ELEMENTS = ['hr'];

interface LinkProps {
  href?: string | undefined;
  children?: ReactNode;
}

function makeComponents(tools: Pick<UseI18n, 't' | 'translateError'>, canShare: boolean, headings: boolean): Components {
  const level4 = ({ children }: { children?: ReactNode }) => <h4 className="ae-chat__heading">{children}</h4>;
  return {
    ...(headings ? { h1: level4, h2: level4, h3: level4, h4: level4, h5: level4, h6: level4 } : {}),
    a({ href, children }: LinkProps) {
      // `urlTransform` already dropped anything that is not an absolute http(s) URL: without an href it is only text
      if (href === undefined) return <span>{children}</span>;
      const shareable = canShare && isShareableMedia(href);
      return (
        <>
          <a href={href} target="_blank" rel="noopener noreferrer nofollow" title={href} className="ae-chat__link">
            {children}
          </a>
          {shareable && (
            <Button
              variant="ghost"
              size="sm"
              className="ae-chat__share"
              onClick={() => {
                void shareVideoFromChat(href, tools);
              }}
            >
              {tools.t('Share this video', { ns: 'buttons' })}
            </Button>
          )}
        </>
      );
    },
    // images are never fetched (a remote image would tell its host who reads the chat): the alt text stands in for them
    img({ alt, src }) {
      const text = typeof alt === 'string' ? alt.trim() : '';
      // the address is shown with its host and opens only on a click; `LinkPreview` never requests it
      if (typeof src === 'string' && src !== '') return <LinkPreview href={src} label={text === '' ? tools.t('(image)', { ns: 'labels' }) : text} />;
      return <span className="ae-chat__image">{text === '' ? tools.t('(image)', { ns: 'labels' }) : text}</span>;
    },
    // a table never widens the 340 px drawer: it scrolls inside its own box
    table({ children }) {
      return (
        <div className="ae-chat__table">
          <table>{children}</table>
        </div>
      );
    },
  };
}

/**
 * The Markdown renderer of the chat (a lazy chunk: `MessageBody` loads it on first use, so `react-markdown`, `remark-gfm` and
 * `rehype-sanitize` stay out of the entry bundle). Policy of `./markdown.ts`. Memoised on the text, so a long conversation does not
 * re-parse every message when a new one arrives. A fenced code block is highlighted once the (lazy) highlighter chunk has loaded.
 */
export const MarkdownBody = memo(function MarkdownBody({ text, headings = false }: MarkdownBodyProps) {
  const i18n = useI18n();
  const sharing = usePlayerSharingAvailable();
  const shareAllowed = useButtonFlag('chat', 'share_video');
  const canShare = sharing && shareAllowed;
  const highlight = useCodeHighlighter(hasCodeFence(text));
  const { t, translateError } = i18n;
  const components = useMemo(() => makeComponents({ t, translateError }, canShare, headings), [t, translateError, canShare, headings]);
  const rehypePlugins = useMemo(() => (highlight === null ? [[rehypeSanitize, SANITIZE_SCHEMA]] : [[rehypeSanitize, SANITIZE_SCHEMA], highlight]), [highlight]);
  return (
    <div className="ae-chat__markdown" dir="auto" translate="no">
      <Markdown
        remarkPlugins={REMARK_PLUGINS as never}
        rehypePlugins={rehypePlugins as never}
        components={components}
        skipHtml
        disallowedElements={headings ? HEADING_ELEMENTS : DISALLOWED_ELEMENTS}
        unwrapDisallowed
        urlTransform={safeLinkUrl}
      >
        {text}
      </Markdown>
    </div>
  );
});
