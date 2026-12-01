/**
 * Markdown policy of the chat (P5-T01). A message is text written by another participant: it never becomes HTML.
 * `react-markdown` builds React elements (no HTML string is ever injected, raw HTML in the source is skipped) and
 * `rehype-sanitize` filters what the parser produced (default GitHub-style schema: no script, style, iframe, event handler,
 * `javascript:` or `data:` URL). On top of that:
 *  - only absolute `http:`/`https:` links survive (`urlTransform`): no relative, protocol-relative, `mailto:`, `tel:` or fragment link,
 *    so a message can neither navigate inside the app nor touch the `#clavis` fragment;
 *  - images are never rendered (the component shows their alt text instead): a remote image would be fetched by every reader's browser and leak their IP;
 *  - headings and rules are flattened: a chat bubble is not a document.
 */
import { defaultSchema, type Options as SanitizeOptions } from 'rehype-sanitize';

/** Elements removed (their text children stay). Images are not listed: `MessageBody` replaces them with their alt text. */
export const DISALLOWED_ELEMENTS: string[] = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'];

/** The default sanitising schema of `rehype-sanitize`: nothing is added on purpose (class names only on code blocks, as it ships). */
export const SANITIZE_SCHEMA: SanitizeOptions = defaultSchema;

/** Longest URL that is kept as a link. */
export const LINK_URL_MAX = 2048;

/**
 * `urlTransform` of react-markdown: the URL when it is an absolute http(s) URL with a host and no credentials, else `null`
 * (the link is then shown as plain text).
 */
export function safeLinkUrl(url: string): string | null {
  if (url.length > LINK_URL_MAX) return null;
  try {
    const u = new URL(url);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname === '' || u.username !== '' || u.password !== '') return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Whether a message may hold a fenced code block (decides if the highlighter chunk is worth loading). */
export const hasCodeFence = (text: string): boolean => text.includes('```') || text.includes('~~~');
