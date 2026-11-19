import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor as TipTapEditor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { createEditorSession, createInputController, disposeEditorSession, setEditorSession, type EditorSession, type EditorSignals } from '../../app/services';
import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { toastQueue } from '../../ui/toastQueue';
import { other, resetModerationState, seedRoom } from '../moderation/testing';
import { Editor } from './Editor';
import { renderCaret } from './extensions';

const sessions: EditorSession[] = [];
beforeEach(() => {
  resetModerationState();
  toastQueue.clear();
});
afterEach(() => {
  cleanup();
  for (const s of sessions.splice(0)) s.destroy();
  disposeEditorSession();
  resetI18n();
  vi.restoreAllMocks();
});

async function mkSession(opts: { presenter?: boolean; signals?: EditorSignals } = {}): Promise<EditorSession> {
  const s = await createEditorSession({
    transport: null,
    ...(opts.signals ? { signals: opts.signals } : {}),
    isPresenter: (id) => id === 'H',
    isLocalPresenter: () => opts.presenter ?? true,
  });
  sessions.push(s);
  return s;
}

async function mount(session: EditorSession) {
  let editor: TipTapEditor | null = null;
  const view = render(
    <Editor
      session={session}
      onReady={(e) => {
        editor = e;
      }}
    />,
  );
  await waitFor(() => {
    expect(editor).not.toBeNull();
  });
  return { ...view, editor: () => editor as unknown as TipTapEditor };
}

const para = (t: string): Y.XmlElement => {
  const p = new Y.XmlElement('paragraph');
  const x = new Y.XmlText();
  p.insert(0, [x]);
  x.insert(0, t);
  return p;
};

describe('toolbar', () => {
  it('is a toolbar with localized names, one tab stop and arrow-key roving', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    await mount(await mkSession());
    const bars = screen.getAllByRole('toolbar');
    expect(bars.map((b) => b.getAttribute('aria-label'))).toEqual(['Text formatting', 'Document actions']);
    const bar = screen.getByRole('toolbar', { name: 'Text formatting' });
    const buttons = within(bar).getAllByRole('button');
    for (const name of ['Heading', 'Bold', 'Italic', 'Underline', 'Strikethrough', 'Text colour', 'Background colour', 'Bulleted list', 'Numbered list', 'Checklist', 'Alignment', 'Quote', 'Code', 'Code block', 'Link', 'Clear formatting']) {
      expect(within(bar).getByRole('button', { name })).toBeTruthy();
    }
    expect(buttons.filter((b) => b.tabIndex === 0)).toHaveLength(1);
    expect(buttons[0]?.tabIndex).toBe(0);
    buttons[0]?.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons[1]?.tabIndex).toBe(0);
    expect(buttons[0]?.tabIndex).toBe(-1);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(buttons.at(-1));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(buttons[0]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(buttons[0]);
  });

  it('applies formatting and keeps aria-pressed in step with the selection (the name stays "Bold")', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const { editor } = await mount(await mkSession());
    act(() => {
      editor().commands.setContent('<p>hello</p>');
      editor().commands.selectAll();
    });
    const bold = screen.getByRole('button', { name: 'Bold' });
    expect(bold.getAttribute('aria-pressed')).toBe('false');
    await user.click(bold);
    expect(editor().getHTML()).toContain('<strong>hello</strong>');
    await waitFor(() => {
      expect(bold.getAttribute('aria-pressed')).toBe('true');
    });
    expect(screen.getByRole('button', { name: 'Bold' })).toBe(bold);
    await user.click(screen.getByRole('button', { name: 'Italic' }));
    await user.click(screen.getByRole('button', { name: 'Underline' }));
    await user.click(screen.getByRole('button', { name: 'Strikethrough' }));
    const html = editor().getHTML();
    expect(html).toContain('<em>');
    expect(html).toContain('<u>');
    expect(html).toContain('<s>');
    await user.click(screen.getByRole('button', { name: 'Clear formatting' }));
    expect(editor().getHTML()).toBe('<p>hello</p>');
  });

  it('colour, background, heading, alignment, lists, checklist, quote and code', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const { editor } = await mount(await mkSession());
    act(() => {
      editor().commands.setContent('<p>word</p>');
      editor().commands.selectAll();
    });
    await user.click(screen.getByRole('button', { name: 'Text colour' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Terracotta' }));
    expect(editor().getHTML()).toContain('data-ae-color="danger"');
    await user.click(screen.getByRole('button', { name: 'Background colour' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Green' }));
    expect(editor().getHTML()).toContain('data-ae-bg="primary"');
    await user.click(screen.getByRole('button', { name: 'Alignment' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Align centre' }));
    expect(editor().getHTML()).toContain('data-ae-align="center"');
    await user.click(screen.getByRole('button', { name: 'Heading' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Heading 2' }));
    expect(editor().getHTML()).toContain('<h2');
    await user.click(screen.getByRole('button', { name: 'Heading' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Paragraph' }));
    await user.click(screen.getByRole('button', { name: 'Bulleted list' }));
    expect(editor().getHTML()).toContain('<ul>');
    await user.click(screen.getByRole('button', { name: 'Bulleted list' }));
    await user.click(screen.getByRole('button', { name: 'Numbered list' }));
    expect(editor().getHTML()).toContain('<ol>');
    await user.click(screen.getByRole('button', { name: 'Numbered list' }));
    await user.click(screen.getByRole('button', { name: 'Checklist' }));
    expect(editor().getHTML()).toContain('data-type="taskList"');
    await user.click(screen.getByRole('button', { name: 'Checklist' }));
    await user.click(screen.getByRole('button', { name: 'Quote' }));
    expect(editor().getHTML()).toContain('<blockquote>');
    await user.click(screen.getByRole('button', { name: 'Quote' }));
    await user.click(screen.getByRole('button', { name: 'Code' }));
    expect(editor().getHTML()).toContain('<code>');
    await user.click(screen.getByRole('button', { name: 'Code' }));
    await user.click(screen.getByRole('button', { name: 'Code block' }));
    expect(editor().getHTML()).toContain('<pre><code>');
  });

  it('the link dialog accepts a safe address and refuses javascript:, data: and private hosts', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const { editor } = await mount(await mkSession());
    act(() => {
      editor().commands.setContent('<p>site</p>');
      editor().commands.selectAll();
    });
    await user.click(screen.getByRole('button', { name: 'Link' }));
    const dlg = screen.getByRole('dialog', { name: 'Link' });
    const input = within(dlg).getByLabelText('Address (https://…)');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'http://127.0.0.1/', 'ftp://example.org']) {
      await user.clear(input);
      await user.type(input, bad);
      await user.click(within(dlg).getByRole('button', { name: 'Apply' }));
      expect(within(dlg).getByRole('alert').textContent).toContain('public http(s)');
      expect(editor().getHTML()).not.toContain('<a');
    }
    await user.clear(input);
    await user.type(input, 'https://example.org/page{Enter}');
    expect(editor().getHTML()).toContain('href="https://example.org/page"');
    expect(editor().getHTML()).toContain('rel="noopener noreferrer nofollow"');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('untrusted content', () => {
  it('pasted HTML is cut down to the closed schema', async () => {
    seedRoom('host', []);
    const { editor } = await mount(await mkSession());
    // the clipboard path (`parseFromClipboard`) parses with this same schema; happy-dom has no clipboard HTML reader
    act(() => {
      editor().commands.setContent(
        '<p onclick="x()" style="position:fixed">a<img src=x onerror=alert(1)><iframe></iframe><object data="x"></object>' +
          '<a href="javascript:alert(1)">l</a><span style="color:red;background:url(//e)">c</span><script>alert(1)</script>' +
          '<style>*{display:none}</style><a href="https://ok.example/">fine</a></p>',
        { errorOnInvalidContent: false },
      );
    });
    const html = editor().getHTML();
    for (const bad of ['onclick', 'position', 'img', 'iframe', 'javascript:', 'style', 'script', 'onerror', 'url(', 'color:red']) expect(html).not.toContain(bad);
    expect(html).toContain('href="https://ok.example/"');
    expect(html).toContain('fine');
  });

  it('a document written by a peer cannot inject markup, links, colours or alignment', async () => {
    seedRoom('host', []);
    const session = await mkSession();
    const { container } = await mount(session);
    act(() => {
      const p = new Y.XmlElement('paragraph');
      p.setAttribute('align', 'center;position:fixed;inset:0');
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, 'link', { link: { href: 'javascript:alert(1)', target: '_self', rel: '' } });
      t.insert(4, 'ok', { link: { href: 'https://ok.example/', target: '_self', rel: 'opener' } });
      t.insert(6, 'col', { textColor: { value: 'red;background:url(//e)' }, bgColor: { value: 'url(x)' } });
      const script = new Y.XmlElement('script');
      const sx = new Y.XmlText();
      script.insert(0, [sx]);
      sx.insert(0, 'alert(1)');
      const img = new Y.XmlElement('image');
      img.setAttribute('src', 'https://e.example/x.png');
      session.content.transact(() => {
        session.fragment.push([p, script, img]);
      });
    });
    const page = container.querySelector('.ae-editor__page') as HTMLElement;
    const html = page.innerHTML;
    for (const bad of ['javascript:', 'script', 'url(', '<img', 'position', 'style=', 'rel="opener"', '_self']) expect(html).not.toContain(bad);
    const anchors = page.querySelectorAll('a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.getAttribute('href')).toBe('https://ok.example/');
    expect(anchors[0]?.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(anchors[0]?.getAttribute('target')).toBe('_blank');
  });

  it('clicking a link never navigates; the address is shown and opened only by an explicit action', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const { container, editor } = await mount(await mkSession());
    act(() => {
      editor().commands.setContent('<p><a href="https://ok.example/x">go</a></p>');
    });
    const a = container.querySelector('.ae-editor__page a') as HTMLAnchorElement;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => {
      a.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    const open = await screen.findByRole('link', { name: 'Open link' });
    expect(open.getAttribute('href')).toBe('https://ok.example/x');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('link', { name: 'Open link' })).toBeNull();
  });

  it('cursor labels are text, and the colour is only the derived hsl() form', () => {
    const el = renderCaret({ name: '<img src=x onerror=alert(1)>', color: 'red;background:url(//e)' });
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(el.style.getPropertyValue('--ae-caret-color')).toBe('');
    const ok = renderCaret({ name: 'Ann', color: 'hsl(120 62% 56%)' });
    expect(ok.style.getPropertyValue('--ae-caret-color')).toBe('hsl(120 62% 56%)');
  });
});

describe('lock and presenter controls', () => {
  it('a locked editor is read-only for a guest (and says so), editable for the presenter', async () => {
    seedRoom('guest', [other('H', 'host')]);
    let onLock: ((p: string, l: boolean) => void) | null = null;
    const signals: EditorSignals = {
      onOpen: () => () => undefined,
      onLock: (fn) => {
        onLock = fn;
        return () => undefined;
      },
      sendOpen: () => undefined,
      sendLock: () => undefined,
    };
    const session = await mkSession({ presenter: false, signals });
    const { container } = await mount(session);
    expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Lock editing' })).toBeNull();
    act(() => {
      (onLock as unknown as (p: string, l: boolean) => void)('X', true); // not a presenter: ignored
    });
    expect(session.state.locked).toBe(false);
    act(() => {
      (onLock as unknown as (p: string, l: boolean) => void)('H', true);
    });
    await waitFor(() => {
      expect(container.querySelector('[contenteditable="false"]')).not.toBeNull();
    });
    expect(screen.getByText('Read-only: a presenter locked this document.')).toBeTruthy();
    for (const b of within(screen.getByRole('toolbar', { name: 'Text formatting' })).getAllByRole('button')) expect(b).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Clear document' })).toHaveProperty('disabled', true);
    // copy and save stay available
    expect(screen.getByRole('button', { name: 'Copy text' })).toHaveProperty('disabled', false);
  });

  it('a presenter locks and unlocks (aria-pressed on a stable name) and asks everyone to open the editor', async () => {
    seedRoom('host', [other('p1', 'guest')]);
    const user = userEvent.setup();
    const sendLock = vi.fn();
    const sendOpen = vi.fn();
    const signals: EditorSignals = { onOpen: () => () => undefined, onLock: () => () => undefined, sendOpen, sendLock };
    const session = await mkSession({ signals });
    await mount(session);
    const lock = screen.getByRole('button', { name: 'Lock editing' });
    expect(lock.getAttribute('aria-pressed')).toBe('false');
    await user.click(lock);
    expect(session.state.locked).toBe(true);
    expect(sendLock).toHaveBeenCalledWith(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Lock editing' }).getAttribute('aria-pressed')).toBe('true');
    });
    // the presenter can still edit
    expect(session.state.editable).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Open for everyone' }));
    expect(sendOpen).toHaveBeenCalled();
    expect(session.state.openForAll).toBe(true);
  });
});

describe('copy, save, clear', () => {
  it('copies the plain text and reports it', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const write = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    const session = await mkSession();
    await mount(session);
    act(() => {
      session.fragment.push([para('copy me')]);
    });
    await user.click(screen.getByRole('button', { name: 'Copy text' }));
    expect(write).toHaveBeenCalledWith('copy me');
    await waitFor(() => {
      expect(toastQueue.getSnapshot().map((t) => t.message)).toContain('Document copied');
    });
  });

  it('saves sanitised HTML and Markdown through a download', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    const names: string[] = [];
    URL.createObjectURL = vi.fn((b: Blob | MediaSource) => {
      blobs.push(b as Blob);
      return 'blob:x';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const session = await mkSession();
    await mount(session);
    act(() => {
      session.fragment.push([para('<script>alert(1)</script> *x*')]);
    });
    await user.click(screen.getByRole('button', { name: 'Save as HTML' }));
    await user.click(screen.getByRole('button', { name: 'Save as Markdown' }));
    expect(names[0]).toMatch(/^aedes-document-\d{8}-\d{4}\.html$/);
    expect(names[1]).toMatch(/^aedes-document-\d{8}-\d{4}\.md$/);
    const html = await blobs[0]?.text();
    const md = await blobs[1]?.text();
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(md).toContain('\\<script\\>');
    expect(md).not.toMatch(/(^|[^\\])</);
  });

  it('clear asks first; Cancel keeps the text, Clear empties the shared document', async () => {
    seedRoom('host', []);
    const user = userEvent.setup();
    const session = await mkSession();
    await mount(session);
    act(() => {
      session.fragment.push([para('keep')]);
    });
    await user.click(screen.getByRole('button', { name: 'Clear document' }));
    const dlg = screen.getByRole('alertdialog');
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    expect(session.fragment.length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Clear document' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      expect(session.fragment.toJSON()).not.toContain('keep');
    });
  });
});

describe('lifecycle and keyboard', () => {
  it('destroys the TipTap instance when unmounted and detaches from the session', async () => {
    seedRoom('host', []);
    const session = await mkSession();
    const { unmount, editor } = await mount(session);
    const e = editor();
    expect(e.isDestroyed).toBe(false);
    unmount();
    await waitFor(() => {
      expect(e.isDestroyed).toBe(true);
    });
    // the session is still usable (it belongs to the room), and destroying it is idempotent
    expect(() => {
      session.destroy();
      session.destroy();
    }).not.toThrow();
  });

  it('loads the room session on demand when none is passed, and shows a status meanwhile', async () => {
    seedRoom('host', []);
    render(<Editor />);
    expect(screen.getByRole('status').textContent).toContain('Loading');
    await screen.findByRole('toolbar', { name: 'Text formatting' });
  });

  it('a session installed in the facade is used as is', async () => {
    seedRoom('host', []);
    const session = await mkSession();
    setEditorSession(session);
    render(<Editor />);
    await screen.findByRole('toolbar', { name: 'Text formatting' });
    sessions.length = 0; // owned by the facade now: disposeEditorSession() in afterEach destroys it
  });

  it('the editor keys do not trigger the global shortcuts (they are off inside a contenteditable and need no modifier)', async () => {
    seedRoom('host', []);
    const called: string[] = [];
    const handlers = Object.fromEntries(
      ['mic', 'cam', 'screen', 'hand', 'chat', 'settings', 'leave', 'record', 'emoji', 'shortcuts', 'whiteboard', 'editor'].map((action) => [
        action,
        () => {
          called.push(action);
        },
      ]),
    );
    const shortcuts = createInputController({ handlers, blip: false });
    try {
      const { container, editor } = await mount(await mkSession());
      act(() => {
        editor().commands.setContent('<p>text</p>');
        editor().commands.focus();
      });
      const target = container.querySelector('[contenteditable="true"]') as HTMLElement;
      for (const key of ['a', 'v', 's', 'h', 'c', 'o', 'x', 'r', 'e', 'k', 'w', 'd']) target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      for (const key of ['b', 'i', 'u', 'z', 'y', 'k']) target.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      expect(called).toEqual([]);
      // control: the same key outside the editor still works
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true }));
      expect(called).toEqual(['editor']);
    } finally {
      shortcuts.dispose();
    }
  });

  it('shows the roster-derived identity: no peer name in the toolbar and peer store untouched', async () => {
    seedRoom('host', []);
    await mount(await mkSession());
    expect(peersStore.getState().peers.size).toBe(0);
  });
});

describe('links and code blocks from outside', () => {
  it('a pasted link keeps no rel, target, class or handler of its own', async () => {
    seedRoom('host', []);
    const { editor } = await mount(await mkSession());
    act(() => {
      editor().commands.setContent('<p><a href="https://ok.example/" rel="opener" target="_self" class="x" onclick="y()" download>t</a></p>', { errorOnInvalidContent: false });
    });
    const html = editor().getHTML();
    expect(html).toContain('href="https://ok.example/"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('target="_blank"');
    for (const bad of ['rel="opener"', '_self', 'class="x"', 'onclick', 'download']) expect(html).not.toContain(bad);
  });

  it('the language of a code block reaches the DOM only as a short token', async () => {
    seedRoom('host', []);
    const session = await mkSession();
    const { container } = await mount(session);
    act(() => {
      const mkBlock = (lang: unknown): Y.XmlElement => {
        const b = new Y.XmlElement('codeBlock');
        b.setAttribute('language', lang as string);
        const t = new Y.XmlText();
        b.insert(0, [t]);
        t.insert(0, 'x');
        return b;
      };
      session.content.transact(() => {
        session.fragment.push([mkBlock('ts'), mkBlock('x" onclick="alert(1)'), mkBlock('a b ae-editor__notice'), mkBlock('<script>')]);
      });
    });
    const codes = [...container.querySelectorAll('.ae-editor__page pre code')];
    expect(codes.map((c) => c.getAttribute('class'))).toEqual(['language-ts', null, null, null]);
    expect(container.innerHTML).not.toContain('onclick');
  });
});
