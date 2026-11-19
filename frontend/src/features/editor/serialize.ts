/**
 * Document export: Yjs fragment -> plain JSON -> HTML / Markdown / text. Everything is rebuilt from a closed list of
 * nodes and marks with validated attributes; the content of the document is never copied through as markup:
 *  - HTML: text is escaped, tags and attributes come from this file, a link is emitted only when `isSafeLink` accepts it
 *    (and always with `rel="noopener noreferrer nofollow"`), colours and alignment come from `palette.ts` as fixed values;
 *  - Markdown: text is escaped, no raw HTML is ever written (underline, colour and alignment have no Markdown form and are dropped).
 * Depth and node count are capped, so a hostile document cannot exhaust the stack or the CPU of an export.
 * The functions are pure (no DOM, no Yjs value import) so the leave prompt can use them without the editor loaded.
 */
import { EXPORT_BG_COLORS, EXPORT_TEXT_COLORS, isAlignKey, isBgColorKey, isTextColorKey } from './palette';

export interface JMark {
  type: string;
  attrs?: Record<string, unknown>;
}
export interface JNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JNode[];
  text?: string;
  marks?: JMark[];
}

export interface ExportOptions {
  isSafeLink: (url: string) => boolean;
}

export const MAX_DEPTH = 24;
export const MAX_NODES = 200_000;

// ---- Yjs fragment -> JSON ------------------------------------------------------------------------------------------

interface YTextLike {
  toDelta(): { insert?: unknown; attributes?: Record<string, unknown> }[];
}
interface YElementLike {
  nodeName: string;
  getAttributes(): Record<string, unknown>;
  toArray(): unknown[];
}
export interface YFragmentLike {
  toArray(): unknown[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isElement = (n: unknown): n is YElementLike => isObj(n) && typeof n['nodeName'] === 'string' && typeof n['toArray'] === 'function' && typeof n['getAttributes'] === 'function';
const isText = (n: unknown): n is YTextLike => isObj(n) && typeof n['toDelta'] === 'function' && !('nodeName' in n);

/** Reads the document the way `@tiptap/y-tiptap` writes it, without needing the editor (or its schema). */
export function fragmentToJson(fragment: YFragmentLike): JNode {
  let budget = MAX_NODES;
  const walk = (nodes: unknown[], depth: number): JNode[] => {
    const out: JNode[] = [];
    if (depth > MAX_DEPTH) return out;
    for (const n of nodes) {
      if (budget-- <= 0) return out;
      if (isElement(n)) {
        const node: JNode = { type: n.nodeName, attrs: n.getAttributes(), content: walk(n.toArray(), depth + 1) };
        out.push(node);
      } else if (isText(n)) {
        for (const d of n.toDelta()) {
          if (typeof d.insert !== 'string' || d.insert === '') continue;
          const marks: JMark[] = [];
          for (const [name, attrs] of Object.entries(d.attributes ?? {})) marks.push({ type: name, attrs: isObj(attrs) ? attrs : {} });
          out.push({ type: 'text', text: d.insert, marks });
        }
      }
    }
    return out;
  };
  return { type: 'doc', content: walk(fragment.toArray(), 0) };
}

// ---- helpers --------------------------------------------------------------------------------------------------------

const BLOCKS = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem', 'blockquote', 'codeBlock']);

function level(attrs: Record<string, unknown> | undefined): 1 | 2 | 3 {
  const l = attrs?.['level'];
  return l === 2 ? 2 : l === 3 ? 3 : 1;
}
function startOf(attrs: Record<string, unknown> | undefined): number {
  const s = attrs?.['start'];
  return typeof s === 'number' && Number.isInteger(s) && s >= 1 && s <= 99_999 ? s : 1;
}
const checked = (attrs: Record<string, unknown> | undefined): boolean => attrs?.['checked'] === true;
const alignOf = (attrs: Record<string, unknown> | undefined): string | null => {
  const a = attrs?.['align'];
  return isAlignKey(a) && a !== 'left' ? a : null;
};
const href = (m: JMark): string => (typeof m.attrs?.['href'] === 'string' ? m.attrs['href'] : '');
const markVal = (m: JMark): unknown => m.attrs?.['value'];

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));

/** The text of a node and its descendants (blocks separated by newlines). */
function textOf(n: JNode, depth = 0): string {
  if (depth > MAX_DEPTH) return '';
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  const inner = (n.content ?? []).map((c) => textOf(c, depth + 1));
  return BLOCKS.has(n.type) ? `${inner.join('')}\n` : inner.join('');
}

export function toPlainText(doc: JNode): string {
  return textOf(doc)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isEmptyDoc(doc: JNode): boolean {
  return toPlainText(doc) === '';
}

// ---- HTML ---------------------------------------------------------------------------------------------------------

function htmlInline(n: JNode, o: ExportOptions): string {
  if (n.type === 'hardBreak') return '<br>';
  if (n.type !== 'text') return (n.content ?? []).map((c) => htmlInline(c, o)).join('');
  let s = escapeHtml(n.text ?? '');
  for (const m of n.marks ?? []) {
    switch (m.type) {
      case 'bold':
        s = `<strong>${s}</strong>`;
        break;
      case 'italic':
        s = `<em>${s}</em>`;
        break;
      case 'underline':
        s = `<u>${s}</u>`;
        break;
      case 'strike':
        s = `<s>${s}</s>`;
        break;
      case 'code':
        s = `<code>${s}</code>`;
        break;
      case 'textColor': {
        const v = markVal(m);
        if (isTextColorKey(v)) s = `<span style="color:${EXPORT_TEXT_COLORS[v]}">${s}</span>`;
        break;
      }
      case 'bgColor': {
        const v = markVal(m);
        if (isBgColorKey(v)) s = `<span style="background-color:${EXPORT_BG_COLORS[v]}">${s}</span>`;
        break;
      }
      case 'link': {
        const u = href(m);
        if (o.isSafeLink(u)) s = `<a href="${escapeHtml(u)}" rel="noopener noreferrer nofollow">${s}</a>`;
        break;
      }
      default:
        break; // unknown mark: dropped
    }
  }
  return s;
}

function htmlBlock(n: JNode, o: ExportOptions, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  const kids = (n.content ?? []).map((c) => htmlBlock(c, o, depth + 1)).join('');
  const inline = (n.content ?? []).map((c) => htmlInline(c, o)).join('');
  const al = alignOf(n.attrs);
  const style = al ? ` style="text-align:${al}"` : '';
  switch (n.type) {
    case 'doc':
      return kids;
    case 'paragraph':
      return `<p${style}>${inline}</p>`;
    case 'heading': {
      const l = level(n.attrs);
      return `<h${String(l)}${style}>${inline}</h${String(l)}>`;
    }
    case 'bulletList':
      return `<ul>${kids}</ul>`;
    case 'orderedList': {
      const st = startOf(n.attrs);
      return `<ol${st === 1 ? '' : ` start="${String(st)}"`}>${kids}</ol>`;
    }
    case 'listItem':
      return `<li>${kids}</li>`;
    case 'taskList':
      return `<ul data-type="taskList">${kids}</ul>`;
    case 'taskItem':
      return `<li data-checked="${checked(n.attrs) ? 'true' : 'false'}">${checked(n.attrs) ? '&#9745; ' : '&#9744; '}${kids}</li>`;
    case 'blockquote':
      return `<blockquote>${kids}</blockquote>`;
    case 'codeBlock':
      return `<pre><code>${escapeHtml(textOf(n).replace(/\n$/, ''))}</code></pre>`;
    case 'text':
    case 'hardBreak':
      return htmlInline(n, o);
    default:
      return kids; // unknown node: only its (validated) children survive
  }
}

export function toHtml(doc: JNode, o: ExportOptions): string {
  return htmlBlock(doc, o, 0);
}

/** A standalone page: no script, no external resource (`default-src 'none'`), title as text. */
export function toHtmlDocument(doc: JNode, title: string, o: ExportOptions): string {
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(title)}</title></head><body>${toHtml(doc, o)}</body></html>\n`;
}

// ---- Markdown -------------------------------------------------------------------------------------------------------

function escMd(s: string): string {
  return s
    .replace(/[\\`*_[\]<>&~|]/g, '\\$&')
    .split('\n')
    .map((line) => line.replace(/^(\s*)(\d+)([.)])/, '$1$2\\$3').replace(/^(\s*)([#+\-!>])/, '$1\\$2'))
    .join('\n');
}

function mdUrl(u: string): string {
  return u.replace(/[\s()<>\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function mdInline(n: JNode, o: ExportOptions): string {
  if (n.type === 'hardBreak') return '  \n';
  if (n.type !== 'text') return (n.content ?? []).map((c) => mdInline(c, o)).join('');
  const raw = n.text ?? '';
  const lead = /^\s*/.exec(raw)?.[0] ?? '';
  const trail = raw.length > lead.length ? (/\s*$/.exec(raw)?.[0] ?? '') : '';
  const core = raw.slice(lead.length, raw.length - trail.length);
  if (core === '') return raw;
  let s = escMd(core);
  for (const m of n.marks ?? []) {
    switch (m.type) {
      case 'bold':
        s = `**${s}**`;
        break;
      case 'italic':
        s = `_${s}_`;
        break;
      case 'strike':
        s = `~~${s}~~`;
        break;
      case 'code': {
        const fence = '`'.repeat(Math.max(...(core.match(/`+/g) ?? ['']).map((x) => x.length)) + 1);
        s = `${fence} ${core} ${fence}`;
        break;
      }
      case 'link': {
        const u = href(m);
        if (o.isSafeLink(u)) s = `[${s}](${mdUrl(u)})`;
        break;
      }
      default:
        break; // underline, colours, unknown: no Markdown form
    }
  }
  return `${lead}${s}${trail}`;
}

const hang = (body: string, marker: string): string =>
  body
    .split('\n')
    .map((l, i) => (i === 0 ? marker + l : l === '' ? '' : ' '.repeat(marker.length) + l))
    .join('\n');

function mdBlock(n: JNode, o: ExportOptions, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  const kids = n.content ?? [];
  const blocks = (sep: string): string =>
    kids
      .map((k) => mdBlock(k, o, depth + 1))
      .filter((x) => x !== '')
      .join(sep);
  switch (n.type) {
    case 'doc':
      return blocks('\n\n');
    case 'paragraph':
      return kids.map((c) => mdInline(c, o)).join('');
    case 'heading':
      return `${'#'.repeat(level(n.attrs))} ${kids.map((c) => mdInline(c, o)).join('').replace(/\n/g, ' ')}`;
    case 'blockquote':
      return blocks('\n\n')
        .split('\n')
        .map((l) => `> ${l}`.trimEnd())
        .join('\n');
    case 'codeBlock': {
      const body = textOf(n).replace(/\n$/, '');
      const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) ?? ['']).map((x) => x.length + 1)));
      return `${fence}\n${body}\n${fence}`;
    }
    case 'bulletList':
    case 'taskList':
    case 'orderedList': {
      const start = startOf(n.attrs);
      return kids
        .map((li, i) => {
          const marker = n.type === 'orderedList' ? `${String(start + i)}. ` : n.type === 'taskList' ? `- [${checked(li.attrs) ? 'x' : ' '}] ` : '- ';
          return hang((li.content ?? []).map((b) => mdBlock(b, o, depth + 1)).join('\n'), marker);
        })
        .join('\n');
    }
    case 'listItem':
    case 'taskItem':
      return blocks('\n');
    case 'text':
    case 'hardBreak':
      return mdInline(n, o);
    default:
      return blocks('\n\n');
  }
}

export function toMarkdown(doc: JNode, o: ExportOptions): string {
  return `${mdBlock(doc, o, 0).replace(/\n{3,}/g, '\n\n').trim()}\n`;
}
