/**
 * Syntax highlighting of fenced code blocks in chat messages (P5-T01). This module pulls in `lowlight` and its grammars, so it is
 * only ever loaded with a dynamic `import()` (see `useCodeHighlighter`): a room where nobody posts code never downloads it.
 *
 * It runs AFTER `rehype-sanitize`. Its output is made only of `span` elements with `hljs-*` classes and text nodes, built by lowlight
 * from the text of the block (never from HTML), so it needs no second sanitising pass. A block is highlighted only when it names a
 * language lowlight knows (no auto-detection: it is slow and wrong on short snippets) and is not huge.
 */
import { common, createLowlight } from 'lowlight';

/** Blocks longer than this stay plain: highlighting is linear but the drawer is a 340 px column, not an editor. */
export const HIGHLIGHT_MAX_CHARS = 20_000;

const lowlight = createLowlight(common);

interface HastText {
  type: 'text';
  value: string;
}
interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
}
type HastNode = HastText | HastElement | { type: string; children?: HastNode[] };

const isElement = (n: HastNode): n is HastElement => n.type === 'element';

function textOf(node: HastNode): string {
  if (node.type === 'text') return (node as HastText).value;
  const children = (node as { children?: HastNode[] }).children;
  return children === undefined ? '' : children.map(textOf).join('');
}

function classesOf(el: HastElement): string[] {
  const raw: unknown = el.properties?.['className'];
  if (typeof raw === 'string') return raw.split(' ');
  return Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string') : [];
}

/** The language named by a `language-xxx` class of the code element, lower case, or `null`. */
export function languageOf(code: HastElement): string | null {
  for (const c of classesOf(code)) {
    if (c.startsWith('language-')) {
      const lang = c.slice('language-'.length).toLowerCase();
      return lang === '' ? null : lang;
    }
  }
  return null;
}

function visit(node: HastNode): void {
  const children = (node as { children?: HastNode[] }).children;
  if (children === undefined) return;
  if (isElement(node) && node.tagName === 'pre') {
    for (const child of children) {
      if (!isElement(child) || child.tagName !== 'code') continue;
      const lang = languageOf(child);
      const text = textOf(child);
      if (lang === null || text.length > HIGHLIGHT_MAX_CHARS || !lowlight.registered(lang)) continue;
      try {
        const tree = lowlight.highlight(lang, text);
        child.children = tree.children;
        child.properties = { ...child.properties, className: [...classesOf(child), 'hljs'] };
      } catch {
        /* a grammar that fails leaves the block plain */
      }
    }
    return;
  }
  for (const child of children) visit(child);
}

/** The rehype plugin: `rehypePlugins={[[rehypeSanitize, schema], rehypeHighlightCode]}`. */
export function rehypeHighlightCode() {
  return (tree: HastNode): void => {
    visit(tree);
  };
}

export const highlightLanguages = (): string[] => lowlight.listLanguages();
