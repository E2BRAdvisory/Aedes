/**
 * The closed TipTap schema of the shared editor. The document is remote data: a node or mark that is not listed here
 * does not exist for the editor (ProseMirror drops it), and every attribute that survives is validated again when it
 * is rendered, because Yjs hands ProseMirror whatever a peer wrote.
 *
 * Nodes: paragraph, heading 1-3, bullet / ordered / task lists, blockquote, code block, hard break.
 * Marks: bold, italic, underline, strike, code, link, text colour, background colour.
 * No raw HTML, `iframe`, `script`, `style`, event-handler attribute or image exists in this schema; pasted HTML goes
 * through the same schema. Colours and alignments are KEYS of `palette.ts` rendered as `data-ae-*` attributes that the
 * stylesheet maps to tokens: no CSS value ever comes from the document. Links are `http(s)` URLs accepted by
 * `isSafe` (the shared URL policy), always `rel="noopener noreferrer nofollow"`; one that fails the policy renders as
 * plain text, never as an anchor.
 */
import { Extension, Mark, mergeAttributes, type Extensions } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import CodeBlock from '@tiptap/extension-code-block';
import Link from '@tiptap/extension-link';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import StarterKit from '@tiptap/starter-kit';

import type { EditorSession } from '../../app/services';
import { isAlignKey, isBgColorKey, isTextColorKey, type AlignKey, type BgColorKey, type TextColorKey } from './palette';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    aedesColors: {
      setTextColor: (key: TextColorKey) => ReturnType;
      unsetTextColor: () => ReturnType;
      setBgColor: (key: BgColorKey) => ReturnType;
      unsetBgColor: () => ReturnType;
    };
    aedesAlign: {
      setAlign: (key: AlignKey) => ReturnType;
    };
  }
}

function keyMark(name: string, attr: string, ok: (v: unknown) => boolean): Mark {
  return Mark.create({
    name,
    addAttributes() {
      return {
        value: {
          default: null,
          parseHTML: (el: HTMLElement) => {
            const v = el.getAttribute(attr);
            return ok(v) ? v : null;
          },
          renderHTML: (attrs: Record<string, unknown>) => (ok(attrs['value']) ? { [attr]: attrs['value'] as string } : {}),
        },
      };
    },
    parseHTML() {
      return [{ tag: `span[${attr}]`, getAttrs: (el) => (typeof el !== 'string' && ok(el.getAttribute(attr)) ? null : false) }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', mergeAttributes(HTMLAttributes), 0];
    },
  });
}

export const TextColor = keyMark('textColor', 'data-ae-color', isTextColorKey);
export const BgColor = keyMark('bgColor', 'data-ae-bg', isBgColorKey);

/** The commands of both colour marks (one extension: two extensions defining the same command names would override each other). */
export const ColorCommands = Extension.create({
  name: 'aedesColors',
  addCommands() {
    return {
      setTextColor:
        (key) =>
        ({ commands }) =>
          isTextColorKey(key) && commands.setMark('textColor', { value: key }),
      unsetTextColor:
        () =>
        ({ commands }) =>
          commands.unsetMark('textColor'),
      setBgColor:
        (key) =>
        ({ commands }) =>
          isBgColorKey(key) && commands.setMark('bgColor', { value: key }),
      unsetBgColor:
        () =>
        ({ commands }) =>
          commands.unsetMark('bgColor'),
    };
  },
});

export const Align = Extension.create({
  name: 'aedesAlign',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph', 'heading'],
        attributes: {
          align: {
            default: 'left',
            parseHTML: (el: HTMLElement) => {
              const v = el.getAttribute('data-ae-align');
              return isAlignKey(v) ? v : 'left';
            },
            renderHTML: (attrs: Record<string, unknown>) => (isAlignKey(attrs['align']) && attrs['align'] !== 'left' ? { 'data-ae-align': attrs['align'] } : {}),
          },
        },
      },
    ];
  },
  addCommands() {
    return {
      setAlign:
        (key) =>
        ({ commands }) =>
          isAlignKey(key) && (commands.updateAttributes('paragraph', { align: key }) || commands.updateAttributes('heading', { align: key })),
    };
  },
});

/** Link mark with the one `href` attribute; `rel` and `target` are fixed here, never read from the document. */
export function createLink(isSafe: (url: string) => boolean): typeof Link {
  return Link.configure({
    openOnClick: false,
    autolink: false,
    linkOnPaste: true,
    protocols: ['http', 'https'],
    isAllowedUri: (url) => typeof url === 'string' && isSafe(url),
  }).extend({
    addAttributes() {
      return {
        href: {
          default: null,
          parseHTML: (el: HTMLElement) => el.getAttribute('href'),
        },
      };
    },
    renderHTML({ HTMLAttributes }) {
      const href: unknown = HTMLAttributes['href'];
      if (typeof href !== 'string' || !isSafe(href)) return ['span', 0];
      return ['a', { href, rel: 'noopener noreferrer nofollow', target: '_blank' }, 0];
    },
  });
}

/** The `language` of a code block becomes a CSS class, so it must be a short token (letters, digits, `+`, `#`, `-`): nothing else reaches the DOM. */
export const CODE_LANGUAGE = /^[a-z0-9][a-z0-9+#-]{0,19}$/;

const SafeCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      language: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const m = /(?:^|\s)language-([^\s]+)/.exec(el.firstElementChild?.getAttribute('class') ?? '');
          return m?.[1] !== undefined && CODE_LANGUAGE.test(m[1]) ? m[1] : null;
        },
        // the class is written by renderHTML below, from the validated value
        renderHTML: () => ({}),
      },
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    const lang: unknown = node.attrs['language'];
    const cls = typeof lang === 'string' && CODE_LANGUAGE.test(lang) ? { class: `language-${lang}` } : {};
    return ['pre', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), ['code', cls, 0]];
  },
});

const CARET_COLOR = /^hsl\(\d{1,3} \d{1,3}% \d{1,3}%\)$/;

/** Cursor of a remote user: the name goes in a text node, the colour is set through the CSSOM only if it is the derived `hsl()` form. */
export function renderCaret(user: Record<string, unknown>): HTMLElement {
  const caret = document.createElement('span');
  caret.className = 'ae-caret';
  const color = typeof user['color'] === 'string' && CARET_COLOR.test(user['color']) ? user['color'] : null;
  if (color) caret.style.setProperty('--ae-caret-color', color);
  const label = document.createElement('span');
  label.className = 'ae-caret__label';
  label.textContent = typeof user['name'] === 'string' ? user['name'] : '';
  caret.append(label);
  return caret;
}

export interface BuildOptions {
  session: EditorSession;
  isSafeLink: (url: string) => boolean;
  localUser: { name: string; color: string };
}

export function buildExtensions({ session, isSafeLink, localUser }: BuildOptions): Extensions {
  return [
    StarterKit.configure({
      undoRedo: false, // Collaboration brings the Yjs-aware undo
      horizontalRule: false,
      link: false,
      codeBlock: false,
      heading: { levels: [1, 2, 3] },
      trailingNode: false,
    }),
    SafeCodeBlock,
    createLink(isSafeLink),
    TaskList,
    TaskItem.configure({ nested: true }),
    TextColor,
    BgColor,
    ColorCommands,
    Align,
    Collaboration.configure({ document: session.content, field: 'default' }),
    CollaborationCaret.configure({
      provider: { awareness: session.awareness },
      user: localUser,
      render: renderCaret,
      selectionRender: () => ({ nodeName: 'span', class: 'ae-caret-selection' }),
    }),
  ];
}
