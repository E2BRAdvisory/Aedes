import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { isSafeEditorLink } from '../../app/services';
import { MAX_DEPTH, fragmentToJson, isEmptyDoc, toHtml, toHtmlDocument, toMarkdown, toPlainText, type JNode } from './serialize';

const opts = { isSafeLink: isSafeEditorLink };
const p = (...content: JNode[]): JNode => ({ type: 'paragraph', content });
const text = (t: string, ...marks: { type: string; attrs?: Record<string, unknown> }[]): JNode => ({ type: 'text', text: t, marks });
const doc = (...content: JNode[]): JNode => ({ type: 'doc', content });

describe('toHtml', () => {
  it('escapes text and never emits what the document wrote as markup', () => {
    const html = toHtml(doc(p(text('<script>alert(1)</script> & "q"'))), opts);
    expect(html).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;</p>');
  });

  it('renders the marks of the toolbar, with fixed colours from the palette', () => {
    const html = toHtml(
      doc(p(text('x', { type: 'bold' }, { type: 'italic' }, { type: 'underline' }, { type: 'strike' }, { type: 'textColor', attrs: { value: 'danger' } }, { type: 'bgColor', attrs: { value: 'primary' } }))),
      opts,
    );
    expect(html).toContain('<strong>');
    expect(html).toContain('<em>');
    expect(html).toContain('<u>');
    expect(html).toContain('<s>');
    expect(html).toMatch(/style="color:#[0-9a-f]{6}"/);
    expect(html).toMatch(/style="background-color:#[0-9a-f]{6}"/);
  });

  it('drops colours and marks that are not in the palette (no CSS from the document)', () => {
    const html = toHtml(
      doc(p(text('x', { type: 'textColor', attrs: { value: 'red;background:url(//evil)' } }, { type: 'bgColor', attrs: { value: 'url(javascript:1)' } }, { type: 'onclick', attrs: { value: 'x' } }))),
      opts,
    );
    expect(html).toBe('<p>x</p>');
    const align = toHtml(doc({ type: 'paragraph', attrs: { align: 'center;position:fixed' }, content: [text('a')] }), opts);
    expect(align).toBe('<p>a</p>');
    expect(toHtml(doc({ type: 'paragraph', attrs: { align: 'center' }, content: [text('a')] }), opts)).toBe('<p style="text-align:center">a</p>');
  });

  it('writes a link only for a safe URL, with rel and no target', () => {
    const ok = toHtml(doc(p(text('go', { type: 'link', attrs: { href: 'https://example.org/a?b="c"' } }))), opts);
    expect(ok).toContain('rel="noopener noreferrer nofollow"');
    expect(ok).toContain('href="https://example.org/a?b=&quot;c&quot;"');
    for (const bad of ['javascript:alert(1)', 'data:text/html,<b>', 'http://localhost/x', 'http://192.168.1.1/', '//evil.example', '', 'vbscript:x']) {
      expect(toHtml(doc(p(text('go', { type: 'link', attrs: { href: bad } }))), opts)).toBe('<p>go</p>');
    }
  });

  it('keeps structure: headings, lists, tasks, quote, code', () => {
    const html = toHtml(
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [text('T')] },
        { type: 'heading', attrs: { level: 99 }, content: [text('U')] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('a'))] }] },
        { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [p(text('b'))] }] },
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(text('c'))] }] },
        { type: 'blockquote', content: [p(text('q'))] },
        { type: 'codeBlock', content: [text('<b>&</b>')] },
      ),
      opts,
    );
    expect(html).toContain('<h2>T</h2>');
    expect(html).toContain('<h1>U</h1>');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('<pre><code>&lt;b&gt;&amp;&lt;/b&gt;</code></pre>');
  });

  it('unknown nodes lose their tag and keep only validated children; depth is bounded', () => {
    expect(toHtml(doc({ type: 'iframe', attrs: { src: 'https://evil' }, content: [p(text('in'))] }), opts)).toBe('<p>in</p>');
    let deep: JNode = p(text('deep'));
    for (let i = 0; i < MAX_DEPTH + 10; i++) deep = { type: 'blockquote', content: [deep] };
    expect(() => toHtml(doc(deep), opts)).not.toThrow();
    expect(toHtml(doc(deep), opts)).not.toContain('deep');
  });

  it('a standalone page carries a closed CSP and an escaped title', () => {
    const page = toHtmlDocument(doc(p(text('x'))), '</title><script>1</script>', opts);
    expect(page).toContain("default-src 'none'");
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;/title&gt;');
  });
});

describe('toMarkdown', () => {
  it('escapes Markdown and HTML metacharacters; no raw HTML is written', () => {
    const md = toMarkdown(doc(p(text('<img src=x onerror=1> *x* [a](b) `c`'))), opts);
    expect(md).not.toMatch(/(^|[^\\])</);
    expect(md).toContain('\\<img');
    expect(md).toContain('\\*x\\*');
    expect(md).toContain('\\[a\\]');
  });

  it('escapes a line that would become a heading, a list or a quote', () => {
    const md = toMarkdown(doc(p(text('# not a heading')), p(text('- not a list')), p(text('1. nor this')), p(text('> nor a quote'))), opts);
    expect(md).toContain('\\# not a heading');
    expect(md).toContain('\\- not a list');
    expect(md).toContain('1\\. nor this');
    expect(md).toContain('\\> nor a quote');
  });

  it('links: safe URL only, parentheses and spaces encoded, so the target cannot break out', () => {
    expect(toMarkdown(doc(p(text('x', { type: 'link', attrs: { href: 'https://example.org/a(b)c?q=1' } }))), opts)).toBe('[x](https://example.org/a%28b%29c?q=1)\n');
    expect(toMarkdown(doc(p(text('x', { type: 'link', attrs: { href: 'javascript:alert(1)' } }))), opts)).toBe('x\n');
  });

  it('marks, headings, lists, tasks, quotes and fenced code', () => {
    const md = toMarkdown(
      doc(
        { type: 'heading', attrs: { level: 1 }, content: [text('Title')] },
        p(text('a', { type: 'bold' }), text(' b ', { type: 'italic' }), text('c', { type: 'strike' }), text('d', { type: 'underline' }, { type: 'textColor', attrs: { value: 'danger' } })),
        { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('one'))] }, { type: 'listItem', content: [p(text('two'))] }] },
        { type: 'orderedList', content: [{ type: 'listItem', content: [p(text('first'))] }] },
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [p(text('todo'))] }, { type: 'taskItem', attrs: { checked: true }, content: [p(text('done'))] }] },
        { type: 'blockquote', content: [p(text('quoted'))] },
        { type: 'codeBlock', content: [text('a ``` b')] },
      ),
      opts,
    );
    expect(md).toContain('# Title');
    expect(md).toContain('**a**');
    expect(md).toContain('~~c~~');
    expect(md).toContain('- one\n- two');
    expect(md).toContain('1. first');
    expect(md).toContain('- [ ] todo');
    expect(md).toContain('- [x] done');
    expect(md).toContain('> quoted');
    expect(md).toContain('````\na ``` b\n````');
    expect(md).not.toMatch(/<u>|style=/);
  });
});

describe('plain text, emptiness and the Yjs reader', () => {
  it('plain text and emptiness', () => {
    expect(isEmptyDoc(doc(p()))).toBe(true);
    expect(isEmptyDoc(doc(p(text('  '))))).toBe(true);
    expect(isEmptyDoc(doc(p(text('x'))))).toBe(false);
    expect(toPlainText(doc(p(text('a')), p(text('b'))))).toBe('a\nb');
  });

  it('reads a fragment written the way y-tiptap writes it, and survives a hostile one', () => {
    const d = new Y.Doc();
    const f = d.getXmlFragment('default');
    const para = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    para.insert(0, [t]);
    f.push([para]);
    t.insert(0, 'hello', { bold: {}, link: { href: 'https://example.org' } });
    const json = fragmentToJson(f);
    expect(json.content?.[0]?.content?.[0]).toMatchObject({ type: 'text', text: 'hello' });
    expect(toHtml(json, opts)).toContain('<strong>');
    // a deeply nested document does not blow the stack of the reader
    let el = new Y.XmlElement('blockquote');
    const top = el;
    for (let i = 0; i < 200; i++) {
      const c = new Y.XmlElement('blockquote');
      el.insert(0, [c]);
      el = c;
    }
    f.push([top]);
    expect(() => toHtml(fragmentToJson(f), opts)).not.toThrow();
  });
});
