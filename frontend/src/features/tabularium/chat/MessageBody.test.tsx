// P5-T01: Markdown of the chat. A message is another participant's text: whatever it contains, it must render inert.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setPlayer, type PlayerApi } from '../../../app/services';
import { resetI18n } from '../../../i18n';
import { roomStore } from '../../../store/roomStore';
import { toastQueue } from '../../../ui/toastQueue';
import { MessageBody } from './MessageBody';
import { LINK_URL_MAX, hasCodeFence, safeLinkUrl } from './markdown';
import { codeHighlighterRequested, resetCodeHighlighterForTests } from './useCodeHighlighter';
import { markdownBodyRequested, preloadMarkdownBody, resetMarkdownBodyForTests } from './useMarkdownBody';

// the Markdown pipeline is a lazy chunk: every test but the ones about the loading itself starts with it already loaded
beforeEach(async () => {
  await preloadMarkdownBody();
});

afterEach(() => {
  cleanup();
  setPlayer(null);
  resetI18n();
  resetCodeHighlighterForTests();
  resetMarkdownBodyForTests();
  toastQueue.clear();
  roomStore.setState({ serverInfo: null });
});

const html = (text: string): HTMLElement => {
  const { container } = render(<MessageBody text={text} />);
  return container;
};

describe('MessageBody: not text for an in-page translator', () => {
  it('a message (rendered Markdown or plain source) carries translate="no"', () => {
    expect(html('**bold**').querySelector('.ae-chat__markdown')?.getAttribute('translate')).toBe('no');
    cleanup();
    resetMarkdownBodyForTests();
    expect(html('**bold**').querySelector('.ae-chat__markdown--plain')?.getAttribute('translate')).toBe('no'); // before the chunk arrives
  });
});

describe('MessageBody: the lazy Markdown chunk', () => {
  it('shows the source as plain text until the chunk arrives, then the rendered message; nothing is loaded before the first message', async () => {
    resetMarkdownBodyForTests();
    expect(markdownBodyRequested()).toBe(false);
    const root = html('**bold** and [a link](https://example.com)');
    expect(root.textContent).toBe('**bold** and [a link](https://example.com)');
    expect(root.querySelector('strong, a')).toBeNull();
    await waitFor(() => {
      expect(root.querySelector('strong')?.textContent).toBe('bold');
    });
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/');
  });

  it('the plain phase is inert too: markup is text, never elements', async () => {
    resetMarkdownBodyForTests();
    const root = html('<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>');
    expect(root.querySelector('img, script')).toBeNull();
    expect(root.textContent).toContain('<img src=x');
    await waitFor(() => {
      expect(root.querySelector('.ae-chat__markdown--plain')).toBeNull();
    });
    expect((window as unknown as Record<string, unknown>)['__xss']).toBeUndefined();
  });

  it('a chunk that cannot be loaded leaves the text plain, without throwing or retrying in a loop', async () => {
    resetMarkdownBodyForTests();
    vi.doMock('./MarkdownBody', () => {
      throw new Error('chunk failed');
    });
    const root = html('**still text**');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(root.textContent).toBe('**still text**');
    vi.doUnmock('./MarkdownBody');
  });
});

describe('MessageBody: hostile input renders inert', () => {
  const PAYLOADS: [string, string][] = [
    ['script tag', '<script>window.__xss = 1</script>hello'],
    ['image onerror', '<img src=x onerror="window.__xss=1">'],
    ['iframe', '<iframe src="https://evil.example/"></iframe>'],
    ['svg onload', '<svg onload="window.__xss=1"><circle/></svg>'],
    ['anchor with handler', '<a href="https://example.com" onclick="window.__xss=1">x</a>'],
    ['style element', '<style>body{display:none}</style>'],
    ['markdown javascript link', '[click](javascript:window.__xss=1)'],
    ['markdown javascript link with entity', '[click](&#106;avascript:window.__xss=1)'],
    ['markdown data link', '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)'],
    ['markdown vbscript link', '[click](vbscript:msgbox(1))'],
    ['autolink javascript', '<javascript:window.__xss=1>'],
    ['reference link', '[a][b]\n\n[b]: javascript:window.__xss=1'],
    ['image with javascript src', '![x](javascript:window.__xss=1)'],
    ['html in link text', '[<b onmouseover="window.__xss=1">x</b>](https://example.com)'],
    ['form', '<form action="https://evil.example"><input name=x></form>'],
    ['object', '<object data="https://evil.example/x.swf"></object>'],
    ['meta refresh', '<meta http-equiv="refresh" content="0;url=https://evil.example">'],
  ];

  it.each(PAYLOADS)('%s', (_name, payload) => {
    const root = html(payload);
    expect(root.querySelector('script, iframe, svg, style, form, input, object, meta, img, video, audio, embed, link')).toBeNull();
    for (const el of root.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) expect(attr.startsWith('on')).toBe(false);
      const href = el.getAttribute('href');
      if (href !== null) expect(href).toMatch(/^https?:\/\//);
      expect(el.getAttribute('src')).toBeNull();
      expect(el.getAttribute('style')).toBeNull();
    }
    expect((window as unknown as Record<string, unknown>)['__xss']).toBeUndefined();
  });

  it('shows raw HTML as nothing, never as markup', () => {
    const root = html('before <b>bold</b> after');
    expect(root.querySelector('b')).toBeNull();
  });
});

describe('MessageBody: links', () => {
  it('opens an absolute https link in a new tab with no opener and no referrer, and shows the real address on hover', () => {
    html('see [the docs](https://example.com/a?b=1)');
    const a = screen.getByRole('link', { name: 'the docs' });
    expect(a.getAttribute('href')).toBe('https://example.com/a?b=1');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a.getAttribute('title')).toBe('https://example.com/a?b=1');
  });

  it('turns a bare URL into a link', () => {
    html('go to https://example.com/x now');
    expect(screen.getByRole('link', { name: 'https://example.com/x' })).toBeTruthy();
  });

  it.each([
    ['relative', '[x](/rooms/other)'],
    ['protocol-relative', '[x](//evil.example/a)'],
    ['fragment (the #clavis fragment is never touched)', '[x](#clavis=abc)'],
    ['mailto', '[x](mailto:a@example.com)'],
    ['tel', '[x](tel:+3912345)'],
    ['credentials', '[x](https://user:pw@example.com/)'],
    ['ftp', '[x](ftp://example.com/)'],
  ])('keeps only the text of a %s link', (_name, source) => {
    const root = html(source);
    expect(root.querySelector('a')).toBeNull();
    expect(root.textContent).toContain('x');
  });

  it('removes images and keeps their alt text (nothing is fetched from a third party)', () => {
    const root = html('![a cat](https://tracker.example/pixel.png)');
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('a cat');
  });

  it('an image without alt text is shown as "(image)", and markup in alt text stays text', () => {
    expect(html('![](https://tracker.example/p.png)').textContent).toContain('(image)');
    cleanup();
    const root = html('![<b onmouseover=1>x</b>](https://tracker.example/p.png)');
    expect(root.querySelector('b, img')).toBeNull();
  });

  it('flattens headings and rules', () => {
    const root = html('# Big\n\n---\n\ntext');
    expect(root.querySelector('h1, h2, hr')).toBeNull();
    expect(root.textContent).toContain('Big');
  });

  it('renders emphasis, lists, quotes, inline code and tables', () => {
    const root = html('**b** *i* ~~s~~\n\n- one\n- two\n\n> quote\n\n`code`\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(root.querySelector('strong')?.textContent).toBe('b');
    expect(root.querySelector('em')?.textContent).toBe('i');
    expect(root.querySelectorAll('li')).toHaveLength(2);
    expect(root.querySelector('blockquote')).toBeTruthy();
    expect(root.querySelector('code')?.textContent).toBe('code');
    expect(root.querySelector('.ae-chat__table table')).toBeTruthy();
  });

  it('a single tilde is text (an approximate "~5" must not strike anything through)', () => {
    const root = html('about ~5 or ~6 minutes');
    expect(root.querySelector('del')).toBeNull();
  });

  it('renders very long unbroken text without throwing', () => {
    const root = html('a'.repeat(10_000));
    expect(root.textContent).toHaveLength(10_000);
  });
});

describe('safeLinkUrl', () => {
  it.each([
    ['https://example.com/a b', 'https://example.com/a%20b'],
    ['http://example.com', 'http://example.com/'],
    ['javascript:alert(1)', null],
    ['JaVaScRiPt:alert(1)', null],
    ['data:text/html,x', null],
    ['', null],
    ['not a url', null],
    ['https://', null],
    [`https://example.com/${'a'.repeat(LINK_URL_MAX)}`, null],
  ])('%s', (input, out) => {
    expect(safeLinkUrl(input)).toBe(out);
  });
});

describe('code blocks', () => {
  it('hasCodeFence', () => {
    expect(hasCodeFence('x ```js\n1\n```')).toBe(true);
    expect(hasCodeFence('~~~\nx\n~~~')).toBe(true);
    expect(hasCodeFence('a `b` c')).toBe(false);
  });

  it('highlights a fenced block that names a known language once the chunk has loaded, with no raw markup', async () => {
    const root = html('```js\nconst x = "<img src=x onerror=1>"; // note\n```');
    expect(root.querySelector('pre code')).toBeTruthy();
    await waitFor(() => {
      expect(root.querySelector('pre code.hljs')).toBeTruthy();
    });
    expect(root.querySelectorAll('pre code span[class^="hljs-"]').length).toBeGreaterThan(0);
    expect(root.querySelector('pre code img')).toBeNull();
    expect(root.querySelector('pre code')?.textContent).toContain('<img src=x onerror=1>');
  });

  it('leaves a block without a language, or with an unknown one, as plain text', async () => {
    const root = html('```\nplain\n```\n\n```klingon\nqapla\n```');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(root.querySelectorAll('pre code')).toHaveLength(2);
    expect(root.querySelector('code.hljs')).toBeNull();
    expect(root.querySelector('pre span')).toBeNull();
  });

  it('a message without a fence never loads the highlighter', async () => {
    expect(codeHighlighterRequested()).toBe(false);
    html('just `inline` code and a [link](https://example.com)');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(codeHighlighterRequested()).toBe(false);
    html('```js\n1\n```');
    await waitFor(() => {
      expect(codeHighlighterRequested()).toBe(true);
    });
  });
});

describe('share a video from a link in the chat', () => {
  const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

  function playerApi(open: PlayerApi['open']): PlayerApi {
    return { active: true, open } as unknown as PlayerApi;
  }

  beforeEach(() => {
    roomStore.setState({ serverInfo: null });
  });

  it('a link the player can play gets a "Share this video" button that shares it with the room', async () => {
    const open = vi.fn(() => Promise.resolve({ ok: true as const }));
    setPlayer(playerApi(open));
    html(`watch ${YT}`);
    await userEvent.click(screen.getByRole('button', { name: 'Share this video' }));
    expect(open).toHaveBeenCalledWith(YT, undefined);
    await waitFor(() => {
      expect(toastQueue.getSnapshot().map((x) => x.message)).toContain('Video shared with the room');
    });
  });

  it('a plain web page, an image or a non-https video has no button', () => {
    setPlayer(playerApi(vi.fn()));
    html('https://example.com/page and https://example.com/pic.png and http://cdn.example.org/a.mp4');
    expect(screen.queryByRole('button', { name: 'Share this video' })).toBeNull();
  });

  it('has no button when the server has the player off', () => {
    setPlayer(playerApi(vi.fn()));
    roomStore.setState({ serverInfo: { features: { player: false } } as never });
    html(YT);
    expect(screen.queryByRole('button', { name: 'Share this video' })).toBeNull();
  });
});
