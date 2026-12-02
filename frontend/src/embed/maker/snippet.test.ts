// P5-T28: the snippet generator of /maker.
import { describe, expect, it } from 'vitest';

import { IFRAME_ALLOW } from '../common';
import { AedesIframeApi } from '../iframe-api';
import { stubFramePages } from '../testing';
import { parseJoinInput, parseWidgetInput } from '../widgetConfig';
import { EMPTY_MAKER_INPUT, escapeAttr, generateSnippet, jsString, type MakerInput } from './snippet';

const BS = String.fromCharCode(92);
const LS = String.fromCharCode(0x2028);
const base = (patch: Partial<MakerInput>): MakerInput => ({ ...EMPTY_MAKER_INPUT, domain: 'meet.example.org', room: 'standup', ...patch });
function code(patch: Partial<MakerInput>): string {
  const r = generateSnippet(base(patch));
  if (!r.ok) throw new Error('expected a snippet: ' + r.errors.join());
  return r.code;
}

describe('escapes', () => {
  it('escapeAttr covers the characters that end or open an attribute', () => {
    expect(escapeAttr('a"b\'c<d>&e')).toBe('a&quot;b&#39;c&lt;d&gt;&amp;e');
  });
  it('jsString cannot close a script element or break the literal', () => {
    const s = jsString('</script><b>&' + LS + '"x"');
    expect(s).not.toContain('<');
    expect(s).not.toContain('>');
    expect(s).not.toContain(LS);
    expect(JSON.parse(s)).toBe('</script><b>&' + LS + '"x"');
  });
});

describe('validation', () => {
  it('rejects a domain that is not a host or an https address', () => {
    for (const domain of ['', 'javascript:alert(1)', 'http://example.org', 'a b', 'https://u:p@example.org']) {
      expect(generateSnippet(base({ domain }))).toEqual({ ok: false, errors: ['domain'] });
    }
  });
  it('needs a valid room for the iframe kinds, but not for the widget (brand room)', () => {
    expect(generateSnippet(base({ kind: 'iframe', room: '' }))).toEqual({ ok: false, errors: ['room'] });
    expect(generateSnippet(base({ kind: 'iframe-api', room: 'a/b' }))).toEqual({ ok: false, errors: ['room'] });
    expect(generateSnippet(base({ kind: 'widget', room: '' })).ok).toBe(true);
    expect(generateSnippet(base({ kind: 'widget', room: 'api' }))).toEqual({ ok: false, errors: ['room'] });
  });
  it('accepts http only for loopback', () => {
    expect(generateSnippet(base({ domain: 'http://localhost:3000' })).ok).toBe(true);
  });
});

describe('plain iframe', () => {
  it('writes src, title, allow and the sizes as attributes', () => {
    const c = code({ kind: 'iframe', name: 'Ada', audio: 'false', width: '800', height: '70vh' });
    expect(c).toContain('src="https://meet.example.org/join/standup?name=Ada&amp;audio=false"');
    expect(c).toContain('title="Aedes video room"');
    expect(c).toContain('allow="' + IFRAME_ALLOW + '"');
    expect(c).toContain('width="800"');
    expect(c).not.toContain('height="');
    expect(c).toContain('style="border:0;height:70vh"');
  });
  it('escapes a hostile title and name so they stay inside their attributes', () => {
    const c = code({ kind: 'iframe', title: '"><script>alert(1)</script>', name: '"><img src=x onerror=alert(1)>' });
    expect(c).not.toMatch(/<script|<img/);
    expect(c.match(/<iframe/g)).toHaveLength(1);
    expect(c).toContain('title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(c).toContain('%22%3E%3Cimg');
  });
  it('never carries a token, and drops invalid options', () => {
    const r = generateSnippet({ ...base({ kind: 'iframe', duration: 'soon', avatar: 'javascript:1' }), token: 'a.b.c' } as MakerInput);
    expect(r.ok && r.code).not.toMatch(/token|a\.b\.c|duration|avatar/);
  });
});

describe('iframe API', () => {
  it('writes the script, the origin and the options as literals', () => {
    const c = code({ kind: 'iframe-api', name: 'Ada', audio: 'false', width: '640', height: '480px', title: 'Stand-up' });
    expect(c).toContain('<script src="https://meet.example.org/embed/iframe-api.js"></script>');
    expect(c).toContain('new AedesIframeApi("https://meet.example.org", {');
    expect(c).toContain('room: "standup",');
    expect(c).toContain('name: "Ada",');
    expect(c).toContain('audio: false,');
    expect(c).toContain('width: "640px",');
    expect(c).toContain('height: "480px",');
    expect(c).toContain('title: "Stand-up",');
  });
  it('a hostile value cannot end the script element', () => {
    const c = code({ kind: 'iframe-api', name: '</script><script>alert(1)</script>' });
    expect(c.match(/<\/script>/g)).toHaveLength(2); // the two script elements of the snippet itself
    expect(c).toContain(BS + 'u003c/script' + BS + 'u003e');
  });
});

describe('support widget', () => {
  it('writes data-* attributes only for the values the widget accepts', () => {
    const c = code({
      kind: 'widget',
      room: 'support',
      theme: 'light',
      state: 'bogus',
      position: 'bottom-left',
      draggable: 'false',
      title: 'Help "desk"',
      statusInterval: '45',
      checkStatus: 'true',
      width: '100',
      expertImages: 'https://img.example.org/a.png,http://insecure.example.org/b.png',
      expertNames: 'Ada,Bob',
      name: 'Visitor',
    });
    expect(c).toContain('src="https://meet.example.org/embed/widget.js"');
    expect(c).toContain('data-aedes-widget');
    expect(c).toContain('data-room="support"');
    expect(c).toContain('data-theme="light"');
    expect(c).not.toContain('data-state');
    expect(c).toContain('data-position="bottom-left"');
    expect(c).toContain('data-draggable="false"');
    expect(c).toContain('data-title="Help &quot;desk&quot;"');
    expect(c).toContain('data-status-interval="45"');
    expect(c).toContain('data-check-status="true"');
    expect(c).toContain('data-width="280"'); // clamped to the panel minimum, like the runtime
    expect(c).toContain('data-expert-images="https://img.example.org/a.png"');
    expect(c).toContain('data-expert-names="Ada"');
    expect(c).toContain('data-name="Visitor"');
  });
  it('the JavaScript form uses the option names of AedesWidget.create', () => {
    const c = code({ kind: 'widget-js', room: 'support', onlineText: "We're here", showClose: 'false', buttonLabel: 'Chat' });
    expect(c).toContain('AedesWidget.create({');
    expect(c).toContain('domain: "https://meet.example.org",');
    expect(c).toContain('onlineText: "We\'re here",');
    expect(c).toContain('showClose: false,');
    expect(c).toContain('buttonLabel: "Chat",');
  });
  it('a hostile text stays inside its attribute', () => {
    const c = code({ kind: 'widget', subtitle: '"><script>x</script>' });
    expect(c.match(/<script/g)).toHaveLength(1);
    expect(c).toContain('data-subtitle="&quot;&gt;&lt;script&gt;x&lt;/script&gt;"');
  });
});

describe('snippets read back by the runtime', () => {
  it('the widget tag gives initWidgets the same options', () => {
    const c = code({ kind: 'widget', room: 'support', theme: 'light', position: 'top-left', title: 'A & B' });
    const holder = document.createElement('div');
    holder.innerHTML = c;
    const el = holder.querySelector<HTMLElement>('[data-aedes-widget]');
    expect(el).not.toBeNull();
    const parsed = parseWidgetInput(Object.fromEntries(Object.entries(el?.dataset ?? {})));
    expect(parsed).toMatchObject({ room: 'support', theme: 'light', position: 'top-left', title: 'A & B' });
  });
  it('the plain iframe is parsed back with its attributes intact', () => {
    const holder = document.createElement('div');
    holder.innerHTML = code({ kind: 'iframe', title: 'A "q" & <b>', name: 'x&y' });
    const f = holder.querySelector('iframe');
    expect(f?.getAttribute('title')).toBe('A "q" & <b>');
    expect(new URL(f?.getAttribute('src') ?? '').searchParams.get('name')).toBe('x&y');
    expect(holder.querySelector('b')).toBeNull();
  });
});

describe('round trip through the runtime', () => {
  const widgetInput = { room: 'support', theme: 'light', position: 'top-left', draggable: 'false', title: 'A & "B"', subtitle: "It's us", buttonLabel: 'Chat', showClose: 'false', checkStatus: 'true', width: '400', height: '600' } as const;
  const expected = { room: 'support', theme: 'light', position: 'top-left', draggable: false, title: 'A & "B"', subtitle: "It's us", buttonLabel: 'Chat', showClose: false, checkStatus: true, width: 400, height: 600 };

  it('widget tag -> parseWidgetInput reproduces the input', () => {
    const holder = document.createElement('div');
    holder.innerHTML = code({ kind: 'widget', ...widgetInput, name: 'Ada', audio: 'false' });
    const el = holder.querySelector<HTMLElement>('[data-aedes-widget]');
    const data = Object.fromEntries(Object.entries(el?.dataset ?? {}));
    expect(parseWidgetInput(data)).toMatchObject(expected);
    expect(parseJoinInput(data)).toEqual({ name: 'Ada', audio: false });
  });

  /** The object literal of a generated call: keys are plain identifiers, values JSON literals. */
  function literalOf(c: string): Record<string, unknown> {
    const body = /\(\s*(?:"[^"]*",\s*)?(\{[\s\S]*\})\);/.exec(c)?.[1] ?? '';
    return JSON.parse(body.replace(/^( +)([A-Za-z]+): /gm, '$1"$2": ').replace(/,(\s*\})$/, '$1')) as Record<string, unknown>;
  }

  it('widget-js call -> parseWidgetInput reproduces the input', () => {
    const options = literalOf(code({ kind: 'widget-js', ...widgetInput, name: 'Ada', audio: 'false' }));
    expect(options['domain']).toBe('https://meet.example.org');
    expect(parseWidgetInput(options)).toMatchObject(expected);
    expect(parseJoinInput(options)).toEqual({ name: 'Ada', audio: false });
  });

  it('iframe-api snippet -> the AedesIframeApi constructor builds the same room URL and frame', () => {
    const restore = stubFramePages();
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const options = literalOf(code({ kind: 'iframe-api', name: 'Ada "Q"', audio: 'false', video: 'true', title: 'Stand-up', width: '640', height: '70vh', duration: '30:00' }));
      const api = new AedesIframeApi('https://meet.example.org', { ...(options as { room: string }), parentNode: host });
      expect(api.url).toBe('https://meet.example.org/join/standup?name=Ada+%22Q%22&audio=false&video=true&duration=30%3A00');
      expect(api.iframe.getAttribute('title')).toBe('Stand-up');
      expect(api.iframe.style.getPropertyValue('width')).toBe('640px');
      expect(api.iframe.style.getPropertyValue('height')).toBe('70vh');
      api.destroy();
    } finally {
      host.remove();
      restore();
    }
  });
});
