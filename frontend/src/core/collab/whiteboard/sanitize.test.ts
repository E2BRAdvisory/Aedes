import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { utf8Length } from '../../signaling/payloads';
import { WbObjectDepthMax, WbObjectItemsMax, WbObjectMaxBytes, WbObjectTokensMax, WbTextMaxLen } from '../../signaling/protocol.gen';
import {
  isObjectId,
  objectBudget,
  prepareObject,
  REDUCE_ROUNDS_MAX,
  sanitizeInbound,
  sanitizeReceived,
  sealedObjectBudget,
  type ReduceRequest,
} from './sanitize';

const GOLDEN = join(import.meta.dirname, '../../../../../backend/internal/protocol/testdata/golden');
const golden = (path: string): { objectId: string; object: unknown } => {
  const frame = JSON.parse(readFileSync(join(GOLDEN, path), 'utf8')) as { payload: { objectId: string; object: unknown } };
  return frame.payload;
};

const dataUrl = (mime: string, magic: number[], size = 24): string => {
  const bytes = new Uint8Array(size);
  bytes.set(magic);
  return `data:image/${mime};base64,${Buffer.from(bytes).toString('base64')}`;
};
const PNG = dataUrl('png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = dataUrl('jpeg', [0xff, 0xd8, 0xff]);
const GIF = dataUrl('gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP = dataUrl('webp', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

const rep = (s: string, n: number): string => s.repeat(n);
const deep = (m: number): unknown => JSON.parse(`{"type":"rect","d":${rep('{"d":', m - 1)}{}${rep('}', m - 1)}}`);

// ---- parity vectors with backend/internal/protocol/payloads_wb_test.go (TestPayloadsWbObjectUpsert, TestPayloadsWbObjectURLs) ----
// [name, object (JSON text), verdict] — the verdict of the hub for the same object. A change on one side must change the other.
const ACCEPT = true;
const REFUSE = false;
const VECTORS: [string, string, boolean][] = [
  ['rect', '{"type":"rect","left":1,"top":2,"width":10,"height":10}', ACCEPT],
  ['every type', '{"type":"group","objects":[{"type":"rect"},{"type":"circle"},{"type":"ellipse"},{"type":"triangle"},{"type":"line"},{"type":"polyline"},{"type":"polygon"},{"type":"path"},{"type":"i-text","text":"x"},{"type":"textbox","text":"x"},{"type":"text","text":"x"},{"type":"image","src":"https://example.com/a.png"},{"type":"activeSelection","objects":[]}]}', ACCEPT],
  ['type missing', '{"left":1}', REFUSE],
  ['type unknown', '{"type":"video"}', REFUSE],
  ['type not a string', '{"type":5}', REFUSE],
  ['child type unknown', '{"type":"group","objects":[{"type":"rect"},{"type":"svg"}]}', REFUSE],
  ['child is not an object', '{"type":"group","objects":[3]}', REFUSE],
  ['objects is not an array', '{"type":"group","objects":{}}', REFUSE],
  ['src https', '{"type":"image","src":"https://example.com/a.png"}', ACCEPT],
  ['src png data url', `{"type":"image","src":"${PNG}"}`, ACCEPT],
  ['src jpeg data url', `{"type":"image","src":"${JPEG}"}`, ACCEPT],
  ['src gif data url', `{"type":"image","src":"${GIF}"}`, ACCEPT],
  ['src webp data url', `{"type":"image","src":"${WEBP}"}`, ACCEPT],
  ['src svg data url', '{"type":"image","src":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}', REFUSE],
  ['src svg uppercase', '{"type":"image","src":"data:image/SVG+XML;base64,PHN2Zz48L3N2Zz4="}', REFUSE],
  ['src data url with the wrong magic', `{"type":"image","src":"${dataUrl('png', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])}"}`, REFUSE],
  ['src data url not base64', '{"type":"image","src":"data:image/png;base64,@@@@@@@@@@@@@@@@@@@@"}', REFUSE],
  ['src data url too short for a header', '{"type":"image","src":"data:image/png;base64,iVBO"}', REFUSE],
  ['src http', '{"type":"image","src":"http://example.com/a.png"}', REFUSE],
  ['src javascript', '{"type":"image","src":"javascript:alert(1)"}', REFUSE],
  ['src blob', '{"type":"image","src":"blob:https://example.com/3b9c1c0e-0000-4000-8000-000000000000"}', REFUSE],
  ['src localhost', '{"type":"image","src":"https://localhost/a.png"}', REFUSE],
  ['src private ipv4', '{"type":"image","src":"https://192.168.1.10/a.png"}', REFUSE],
  ['src loopback ipv4', '{"type":"image","src":"https://127.0.0.1/a.png"}', REFUSE],
  ['src link-local', '{"type":"image","src":"https://169.254.169.254/latest"}', REFUSE],
  ['src ipv4-mapped ipv6', '{"type":"image","src":"https://[::ffff:127.0.0.1]/a.png"}', REFUSE],
  ['src not a string', '{"type":"image","src":{"u":1}}', REFUSE],
  ['src nested in a group child', '{"type":"group","objects":[{"type":"image","src":"https://10.0.0.1/x.png"}]}', REFUSE],
  ['src in a nested property', '{"type":"rect","fill":{"type":"pattern","src":"javascript:x"}}', REFUSE],
  ['text', '{"type":"i-text","text":"hello\\nworld"}', ACCEPT],
  ['text not a string', '{"type":"text","text":7}', REFUSE],
  ['text may hold a URL', '{"type":"i-text","text":"see https://example.com and javascript:void"}', ACCEPT],
  ['pattern source https', '{"type":"rect","fill":{"type":"pattern","source":"https://example.com/p.png"}}', ACCEPT],
  ['pattern source png data url', `{"type":"rect","fill":{"type":"pattern","source":"${PNG}"}}`, ACCEPT],
  ['pattern source private ip', '{"type":"rect","fill":{"type":"pattern","source":"https://192.168.1.1/x.png"}}', REFUSE],
  ['pattern source svg', '{"type":"rect","fill":{"type":"pattern","source":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}', REFUSE],
  ['plain strings', '{"type":"rect","fill":"#ff0000","fontFamily":"Arial","originX":"left","tag":"http","note":"https only"}', ACCEPT],
  ['href javascript', '{"type":"rect","href":"javascript:alert(1)"}', REFUSE],
  ['href https', '{"type":"rect","href":"https://example.com/"}', REFUSE],
  ['href data', '{"type":"rect","href":"data:text/html,<script>1</script>"}', REFUSE],
  ['href file', '{"type":"rect","href":"file:///etc/passwd"}', REFUSE],
  ['href blob', '{"type":"rect","href":"blob:https://example.com/uuid"}', REFUSE],
  ['href scheme-relative', '{"type":"rect","href":"//evil.example/x"}', REFUSE],
  ['href upper case', '{"type":"rect","href":"JAVASCRIPT:alert(1)"}', REFUSE],
  ['href leading space', '{"type":"rect","href":"   javascript:alert(1)"}', REFUSE],
  ['href control inside the scheme', '{"type":"rect","href":"java\\tscript:alert(1)"}', REFUSE],
  ['href zero-width inside the scheme', '{"type":"rect","href":"java\\u200bscript:alert(1)"}', REFUSE],
  ['url in an array', '{"type":"rect","tags":["ok","http://192.168.0.1/"]}', REFUSE],
  ['url in a nested object', '{"type":"rect","meta":{"deep":{"link":"https://example.com"}}}', REFUSE],
  ['clipPath', '{"type":"rect","clipPath":{"type":"circle","radius":5}}', ACCEPT],
  ['clipPath null', '{"type":"rect","clipPath":null}', ACCEPT],
  ['clipPath unknown type', '{"type":"rect","clipPath":{"type":"evil","objects":[{"type":"evil2"}]}}', REFUSE],
  ['clipPath without a type', '{"type":"rect","clipPath":{"radius":5}}', REFUSE],
  ['clipPath not an object', '{"type":"rect","clipPath":"x"}', REFUSE],
  ['clipPath src', '{"type":"rect","clipPath":{"type":"image","src":"https://127.0.0.1/a.png"}}', REFUSE],
  ['nested objects array with a bad type', '{"type":"rect","data":{"objects":[{"type":"evil"}]}}', REFUSE],
  ['number at the limit', '{"type":"rect","left":1e15,"top":-1e15}', ACCEPT],
  ['number over the limit', '{"type":"rect","left":1.0000001e15}', REFUSE],
  ['overflowing number', '{"type":"rect","top":1e400}', REFUSE],
  ['overflow inside a path', '{"type":"rect","path":[["L",1,1e999]]}', REFUSE],
  ['tiny number', '{"type":"rect","scaleX":1e-400}', ACCEPT],
  ['text on a path', '{"type":"text","text":"x","path":{"type":"path","path":[["M",0,0]]}}', ACCEPT],
  ['text path that is not a path', '{"type":"text","text":"x","path":{"type":"rect"}}', REFUSE],
];

describe('sanitizeInbound: the verdict of the hub (parity vectors)', () => {
  it.each(VECTORS)('%s', (_name, json, accept) => {
    const r = sanitizeInbound(JSON.parse(json));
    expect(r.ok).toBe(accept);
  });

  it('agrees with the golden upsert fixtures of the hub', () => {
    expect(sanitizeInbound(golden('c2s/wb.object.upsert/valid-min.json').object).ok).toBe(true);
    expect(sanitizeInbound(golden('c2s/wb.object.upsert/valid-unknown-member.json').object).ok).toBe(true);
    expect(sanitizeInbound(golden('c2s/wb.object.upsert/invalid-object-type-unknown.json').object).ok).toBe(false);
    expect(sanitizeInbound(golden('c2s/wb.object.upsert/invalid-object-not-an-object.json').object).ok).toBe(false);
  });

  it('limits: text and strings 10 000 code points, items 10 000, depth 16', () => {
    expect(sanitizeInbound({ type: 'text', text: rep('a', WbTextMaxLen) }).ok).toBe(true);
    expect(sanitizeInbound({ type: 'text', text: rep('a', WbTextMaxLen + 1) }).ok).toBe(false);
    expect(sanitizeInbound({ type: 'rect', fontFamily: rep('a', WbTextMaxLen + 1) }).ok).toBe(false);
    expect(sanitizeInbound({ type: 'rect', tags: ['a', rep('a', WbTextMaxLen + 1)] }).ok).toBe(false);
    const path = (n: number): unknown => ({ type: 'path', path: Array.from({ length: n }, () => ['L', 1, 2]) });
    expect(sanitizeInbound(path(WbObjectItemsMax)).ok).toBe(true);
    expect(sanitizeInbound(path(WbObjectItemsMax + 1)).ok).toBe(false);
    const points = (n: number): unknown => ({ type: 'polyline', points: Array.from({ length: n }, () => ({ x: 1, y: 2 })) });
    expect(sanitizeInbound(points(WbObjectItemsMax + 1)).ok).toBe(false);
    // items are summed over the whole object, not per member
    expect(sanitizeInbound({ type: 'group', objects: [path(5000), points(5001)] }).ok).toBe(false);
    expect(sanitizeInbound(deep(WbObjectDepthMax - 1)).ok).toBe(true);
    const tooDeep = sanitizeInbound(deep(WbObjectDepthMax));
    expect(tooDeep).toMatchObject({ ok: false, code: 'too_complex' });
  });

  it('refuses an object over the token budget before walking it', () => {
    const flood = { type: 'rect', d: new Array<number>(WbObjectTokensMax).fill(1) };
    expect(sanitizeInbound(flood)).toMatchObject({ ok: false, code: 'too_complex' });
  });

  it('strips the reserved keys at every depth and normalises the text (the hub does the same)', () => {
    const r = sanitizeInbound({
      type: 'i-text',
      text: 'é‮vil',
      left: 1.5,
      wbId: 'x',
      wbAuthor: 'a',
      wbAuthorId: 'b',
      authorId: 'c',
      authorName: 'd',
      version: '5.3.0',
      nested: { version: '1', authorId: 'z', big: 12345678901234.5 },
      objects: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const k of ['wbId', 'wbAuthor', 'wbAuthorId', 'authorId', 'authorName', 'version']) {
      expect(r.body).not.toHaveProperty(k);
      expect(r.body['nested']).not.toHaveProperty(k);
    }
    expect(r.body['text']).toBe('évil'); // NFC, U+202E removed
    expect(r.body['left']).toBe(1.5);
    expect((r.body['nested'] as Record<string, unknown>)['big']).toBe(12345678901234.5);
  });

  it('drops keys that reach the prototype and never lets one change it', () => {
    const r = sanitizeInbound(JSON.parse('{"type":"rect","__proto__":{"polluted":true},"constructor":{"x":1},"a":{"__proto__":{"p":1}}}'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.getPrototypeOf(r.body)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.keys(r.body).sort()).toEqual(['a', 'type']);
  });

  it('measures the object as transmitted: 512 KiB exactly passes, one byte more is too large', () => {
    // ordinary strings are limited to 10 000 code points, so the size is spread over many members
    const exactly = (bytes: number): Record<string, unknown> => {
      const o: Record<string, unknown> = { type: 'rect' };
      for (let i = 0; bytes - utf8Length(JSON.stringify({ ...o, z: '' })) > 9000; i++) o[`k${String(i).padStart(3, '0')}`] = rep('a', 9000);
      const rest = bytes - utf8Length(JSON.stringify({ ...o, z: '' }));
      o['z'] = rep('a', rest);
      expect(utf8Length(JSON.stringify(o))).toBe(bytes);
      return o;
    };
    expect(sanitizeInbound(exactly(WbObjectMaxBytes))).toMatchObject({ ok: true, bytes: WbObjectMaxBytes });
    expect(sanitizeInbound(exactly(WbObjectMaxBytes + 1))).toMatchObject({ ok: false, code: 'too_large' });
    expect(sanitizeInbound(exactly(5000), { maxBytes: 5000 })).toMatchObject({ ok: true });
    expect(sanitizeInbound(exactly(5001), { maxBytes: 5000 })).toMatchObject({ ok: false, code: 'too_large' });
    // multi-byte text counts in UTF-8 bytes, not characters
    const wide = sanitizeInbound({ type: 'text', text: rep('\u00e9', 100) });
    expect(wide.ok && wide.bytes).toBe(utf8Length(JSON.stringify({ type: 'text', text: rep('\u00e9', 100) })));
  });

  it('is not an object: refused', () => {
    for (const v of [null, undefined, 3, 'rect', [{ type: 'rect' }]]) expect(sanitizeInbound(v)).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('the size of what arrives is the hub\'s, not the one of a re-serialisation', () => {
  // 90 000 numbers written as `1e15` weigh 450 021 bytes on the wire (the hub takes them: <= 512 KiB, <= 1e15, < 100 000
  // tokens); parsed and written back they are `1000000000000000`, 1.5 MB
  const wire = `{"type":"rect","a":[${rep('1e15,', 89_999)}1e15]}`;

  it('a received object that the hub accepted is not refused for the length of its numbers', () => {
    expect(utf8Length(wire)).toBeLessThanOrEqual(WbObjectMaxBytes);
    const tree = JSON.parse(wire) as unknown;
    expect(utf8Length(JSON.stringify(tree))).toBeGreaterThan(WbObjectMaxBytes); // what the old check measured
    const r = sanitizeReceived(tree);
    expect(r.ok).toBe(true);
  });

  it('the size limit is for what WE send: the same object, re-serialised, is over the limit on the way out', async () => {
    expect(sanitizeInbound(JSON.parse(wire) as unknown)).toMatchObject({ ok: false, code: 'too_large' });
    expect(await prepareObject(JSON.parse(wire) as unknown)).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('every other rule still applies to what is received (shape, types, sources, numbers)', () => {
    expect(sanitizeReceived({ type: 'video' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(sanitizeReceived({ type: 'image', src: 'http://example.com/a.png' })).toMatchObject({ ok: false });
    expect(sanitizeReceived(deep(WbObjectDepthMax))).toMatchObject({ ok: false, code: 'too_complex' });
    expect(sanitizeReceived({ type: 'rect', a: 1e16 })).toMatchObject({ ok: false });
    expect(sanitizeReceived([])).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('type normalisation (Fabric 6 serialises Rect, IText, ActiveSelection...)', () => {
  it('lower-cases every Fabric object, with the canonical names `i-text` and `activeSelection`', () => {
    const r = sanitizeInbound({
      type: 'Group',
      objects: [
        { type: 'Rect' },
        { type: 'Circle' },
        { type: 'IText', text: 'x' },
        { type: 'Textbox', text: 'x' },
        { type: 'Path', path: [['M', 0, 0]] },
        { type: 'Image', src: PNG },
        { type: 'ActiveSelection', objects: [{ type: 'Triangle' }] },
        { type: 'Polyline', points: [{ x: 1, y: 2 }] },
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const kids = r.body['objects'] as { type: string; objects?: { type: string }[] }[];
    expect(r.body['type']).toBe('group');
    expect(kids.map((k) => k.type)).toEqual(['rect', 'circle', 'i-text', 'textbox', 'path', 'image', 'activeSelection', 'polyline']);
    expect(kids[6]?.objects?.[0]?.type).toBe('triangle');
  });

  it('lower-cases nested types at every depth (fills, shadows, filters, clip paths, text paths)', () => {
    const r = sanitizeInbound({
      type: 'Rect',
      fill: { type: 'Linear', coords: { x1: 0 }, colorStops: [{ offset: 0, color: '#000' }] },
      shadow: { type: 'Shadow', blur: 3 },
      filters: [{ type: 'Blur', blur: 1 }, { type: 'ColorMatrix' }],
      clipPath: { type: 'Circle', radius: 3 },
      data: { deep: { inner: { type: 'Pattern', source: PNG } } },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const b = r.body as Record<string, { type?: string }>;
    expect(b['fill']?.type).toBe('linear');
    expect(b['shadow']?.type).toBe('shadow');
    expect(b['clipPath']?.type).toBe('circle');
    expect((r.body['filters'] as { type: string }[]).map((f) => f.type)).toEqual(['blur', 'colormatrix']);
    expect(JSON.stringify(r.body['data'])).toContain('"type":"pattern"');
  });

  it('keeps an unknown type unknown, so it is refused', () => {
    expect(sanitizeInbound({ type: 'Video' })).toMatchObject({ ok: false });
    expect(sanitizeInbound({ type: 'Rect', clipPath: { type: 'Evil' } })).toMatchObject({ ok: false });
  });

  it('does not modify what it was given and returns an object that nobody else holds', () => {
    const input = { type: 'Group', objects: [{ type: 'IText', text: 'x', style: { a: 1 } }] };
    const copy = JSON.stringify(input);
    const r = sanitizeInbound(input);
    expect(JSON.stringify(input)).toBe(copy);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.body['objects'] as unknown[])[0]).not.toBe(input.objects[0]);
  });

  it('is idempotent: what it returns passes again, unchanged', () => {
    const first = sanitizeInbound({ type: 'Group', wbId: 'x', objects: [{ type: 'IText', text: 'é' }], top: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = sanitizeInbound(first.body);
    expect(second.ok && second.body).toEqual(first.body);
  });
});

describe('prepareObject (outbound)', () => {
  it('takes what Fabric serialised: undefined members and NaN become what JSON says; the input is not modified', async () => {
    const input = { type: 'Rect', left: 1, top: undefined, width: Number.NaN, fill: 'red' };
    const r = await prepareObject(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body).toEqual({ type: 'rect', left: 1, width: null, fill: 'red' });
    expect(input.type).toBe('Rect');
  });

  it('refuses what cannot be JSON (cycle, BigInt) instead of throwing', async () => {
    const cyc: Record<string, unknown> = { type: 'rect' };
    cyc['self'] = cyc;
    expect(await prepareObject(cyc)).toMatchObject({ ok: false, code: 'invalid' });
    expect(await prepareObject({ type: 'rect', n: 10n })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await prepareObject(undefined)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('turns a blob: image into a data URL with the injected reader', async () => {
    const read: string[] = [];
    const r = await prepareObject(
      { type: 'group', objects: [{ type: 'Image', src: 'blob:https://example.com/abc' }, { type: 'rect', fill: { type: 'pattern', source: ' BLOB:https://example.com/def' } }] },
      {
        blobToDataUrl: (src) => {
          read.push(src);
          return Promise.resolve(PNG);
        },
      },
    );
    expect(r.ok).toBe(true);
    expect(read).toEqual(['blob:https://example.com/abc', 'BLOB:https://example.com/def']);
    if (r.ok) expect(JSON.stringify(r.body)).not.toContain('blob:');
  });

  it('refuses a blob: image it cannot read: no reader, a null answer, a rejected promise', async () => {
    const obj = { type: 'Image', src: 'blob:https://example.com/abc' };
    expect(await prepareObject(obj)).toMatchObject({ ok: false, code: 'image_unreadable' });
    expect(await prepareObject(obj, { blobToDataUrl: () => Promise.resolve(null) })).toMatchObject({ ok: false, code: 'image_unreadable' });
    expect(await prepareObject(obj, { blobToDataUrl: () => Promise.reject(new Error('revoked')) })).toMatchObject({ ok: false, code: 'image_unreadable' });
    // what the reader returns is judged like any source: an SVG data URL is refused
    const svg = await prepareObject(obj, { blobToDataUrl: () => Promise.resolve('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=') });
    expect(svg).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('applies the same rules as the hub to what leaves', async () => {
    expect(await prepareObject({ type: 'Image', src: 'https://127.0.0.1/a.png' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await prepareObject({ type: 'Rect', href: 'javascript:alert(1)' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await prepareObject(deep(WbObjectDepthMax))).toMatchObject({ ok: false, code: 'too_complex' });
  });

  describe('size: R3, an object is at most 512 KiB as transmitted; images are reduced before the upsert', () => {
    // a valid PNG data URL of about `chars` characters (the hub checks the header, not the whole bitmap)
    const bigPng = (chars: number): string => {
      const bytes = new Uint8Array(Math.floor((chars * 3) / 4));
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
    };
    const image = (src: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'Image', width: 2000, height: 1000, scaleX: 0.5, scaleY: 0.5, src, ...extra });

    it('an object over the limit without a way to reduce it is too_large (nothing is sent)', async () => {
      expect(await prepareObject(image(bigPng(WbObjectMaxBytes + 1000)))).toMatchObject({ ok: false, code: 'too_large' });
    });

    it('reduces the image to what is left of the budget, rescales it to keep its size on the board, and the result fits', async () => {
      const requests: ReduceRequest[] = [];
      const r = await prepareObject(image(bigPng(WbObjectMaxBytes + 90_000), { cropX: 10, cropY: 20 }), {
        reduceImage: (req) => {
          requests.push(req);
          return Promise.resolve({ src: bigPng(Math.floor(req.maxChars * 0.9)), width: 1000, height: 500 });
        },
      });
      expect(r.ok).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ width: 2000, height: 1000 });
      expect(requests[0]?.maxChars).toBeLessThan(WbObjectMaxBytes);
      if (!r.ok) return;
      expect(r.bytes).toBeLessThanOrEqual(WbObjectMaxBytes);
      // half the pixels: the scale doubles (the object looks the same), the crop halves
      expect(r.body).toMatchObject({ type: 'image', width: 1000, height: 500, scaleX: 1, scaleY: 1, cropX: 5, cropY: 10 });
    });

    it('reduces the largest image first and stops as soon as the object fits', async () => {
      const sizes: number[] = [];
      const obj = { type: 'group', objects: [image(bigPng(300_000)), image(bigPng(400_000))] };
      const r = await prepareObject(obj, {
        reduceImage: (req) => {
          sizes.push(req.src.length);
          return Promise.resolve({ src: bigPng(Math.floor(req.maxChars * 0.5)), width: 100, height: 50 });
        },
      });
      expect(r.ok).toBe(true);
      expect(sizes).toHaveLength(1);
      expect(sizes[0]).toBeGreaterThan(390_000); // the 400 000 one
    });

    it('gives up when the reducer cannot do better (null, not smaller, rejected) or after the round limit', async () => {
      const obj = (): Record<string, unknown> => image(bigPng(WbObjectMaxBytes + 90_000));
      expect(await prepareObject(obj(), { reduceImage: () => Promise.resolve(null) })).toMatchObject({ ok: false, code: 'too_large' });
      expect(await prepareObject(obj(), { reduceImage: (req) => Promise.resolve({ src: req.src, width: 1, height: 1 }) })).toMatchObject({ ok: false, code: 'too_large' });
      expect(await prepareObject(obj(), { reduceImage: () => Promise.reject(new Error('canvas lost')) })).toMatchObject({ ok: false, code: 'too_large' });
      let calls = 0;
      const stubborn = await prepareObject(obj(), {
        reduceImage: (req) => {
          calls++;
          return Promise.resolve({ src: req.src.slice(0, req.src.length - 8), width: 1000, height: 500 }); // always barely smaller
        },
      });
      expect(stubborn).toMatchObject({ ok: false, code: 'too_large' });
      expect(calls).toBe(REDUCE_ROUNDS_MAX);
    });

    it('a reduction that is not a safe image is refused like any source', async () => {
      const r = await prepareObject(image(bigPng(WbObjectMaxBytes + 90_000)), {
        reduceImage: () => Promise.resolve({ src: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', width: 1, height: 1 }),
      });
      expect(r).toMatchObject({ ok: false, code: 'invalid' });
    });

    it('an object that is large for another reason than an image is too_large (no image to reduce)', async () => {
      const o: Record<string, unknown> = { type: 'rect' };
      for (let i = 0; i < 60; i++) o[`k${String(i)}`] = rep('a', 9000);
      let called = false;
      const r = await prepareObject(o, {
        reduceImage: () => {
          called = true;
          return Promise.resolve(null);
        },
      });
      expect(r).toMatchObject({ ok: false, code: 'too_large' });
      expect(called).toBe(false);
    });

    it('a room with #clavis has a smaller budget: the sealed wrapper has to fit the same limit', async () => {
      expect(objectBudget(false)).toBe(WbObjectMaxBytes);
      const sealed = sealedObjectBudget();
      expect(sealed).toBeLessThan(WbObjectMaxBytes * 0.76);
      expect(sealed).toBeGreaterThan(WbObjectMaxBytes * 0.7);
      // ClavisKey.seal: ctChars + 80 must not exceed the limit
      expect(Math.ceil(((sealed + 16) * 4) / 3) + 80).toBeLessThanOrEqual(WbObjectMaxBytes);
      const src = bigPng(460_000); // fits plain (460 KB), not sealed (about 393 KB)
      expect((await prepareObject(image(src), { maxBytes: objectBudget(false) })).ok).toBe(true);
      expect(await prepareObject(image(src), { maxBytes: objectBudget(true) })).toMatchObject({ ok: false, code: 'too_large' });
      const fitted = await prepareObject(image(src), {
        maxBytes: objectBudget(true),
        reduceImage: (req) => Promise.resolve({ src: bigPng(Math.floor(req.maxChars * 0.9)), width: 100, height: 50 }),
      });
      expect(fitted.ok && fitted.bytes).toBeLessThanOrEqual(sealed);
    });
  });
});

describe('objectId', () => {
  it('follows the grammar of the hub: 1 to 200 of [A-Za-z0-9:_.-]', () => {
    for (const ok of ['a', 'abc:1.2_3-4', rep('a', 200), '0190a5c2-7e00-7000-8000-000000000001']) expect(isObjectId(ok)).toBe(true);
    for (const bad of ['', 'a/b', 'bad id', rep('a', 201), 'é', 5, null, undefined]) expect(isObjectId(bad)).toBe(false);
  });
});
