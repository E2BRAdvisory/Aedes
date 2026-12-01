/**
 * Codec tests against the golden fixtures shared with the Go backend (02 section 11.1). The files are read in place,
 * there is no copy under frontend/. Cases larger than 64 KiB are not on disk: they are built here from the generated
 * limits.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ClavisKey } from '../crypto/clavis';
import { buildFrame, createSealingRelayCodec, decodeFrame, serializeFrame, uuidV7, type RelayCodec } from './codec';
import { WB_LISTS, type FieldFailureInfo } from './sealedFields';
import { S2C_PAYLOAD_CHECKS, SHAPE_ONLY_TYPES, codePointLength, utf8Length, validationLevel } from './payloads';
import { C2S_SPECS, S2C_SPECS, type C2SMessageType, type ClientToServer, type S2CMessageType, type ServerToClient } from './protocol.gen';

const GOLDEN = join(import.meta.dirname, '../../../../backend/internal/protocol/testdata/golden');
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const PEER = '0190a5c2-7e00-7000-8000-000000000002';

function cases(dir: 'c2s' | 's2c'): { type: string; name: string; file: string }[] {
  const root = join(GOLDEN, dir);
  const out: { type: string; name: string; file: string }[] = [];
  for (const type of readdirSync(root)) {
    for (const f of readdirSync(join(root, type))) {
      if (!f.endsWith('.json') || f.endsWith('.expect.json') || f.endsWith('.canonical.json')) continue;
      out.push({ type, name: f.slice(0, -'.json'.length), file: join(root, type, f) });
    }
  }
  return out;
}

const read = (file: string): string => readFileSync(file, 'utf8');

describe('golden fixtures are present', () => {
  it('the backend fixture tree exists next to the frontend', () => {
    expect(existsSync(GOLDEN)).toBe(true);
    expect(cases('s2c').length).toBeGreaterThan(300);
    expect(cases('c2s').length).toBeGreaterThan(300);
  });
});

describe('decodeFrame: S2C golden fixtures', () => {
  const s2c = cases('s2c');

  it.each(s2c.filter((c) => c.name.startsWith('valid-')))('accepts s2c/$type/$name', ({ file, type }) => {
    const raw = read(file);
    const r = decodeFrame(raw);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) {
      expect(r.msg.type).toBe(type);
      expect(r.msg.payload).toBeTypeOf('object');
    }
  });

  it.each(s2c.filter((c) => c.name === 'invalid-payload-not-object'))('rejects s2c/$type/$name as an invalid envelope', ({ file }) => {
    const r = decodeFrame(read(file));
    expect(r).toMatchObject({ ok: false, code: 'protocol.invalid_envelope', field: '/payload' });
  });

  it.each(s2c.filter((c) => c.name.startsWith('invalid-') && c.name !== 'invalid-payload-not-object'))(
    'rejects s2c/$type/$name where the type has a payload check',
    ({ file, type }) => {
      const full = validationLevel(type as S2CMessageType) === 'full';
      const r = decodeFrame(read(file));
      if (name_is_budget(file)) {
        expect(r).toMatchObject({ ok: false, code: 'protocol.too_large' });
      } else if (full) {
        expect(r.ok, `${type}: ${file}`).toBe(false);
      } else {
        // `shape` types only guarantee a plain object: member rules are the consumer's business (documented level)
        expect(typeof r.ok).toBe('boolean');
      }
    },
  );

  it('every type of the registry has a check or is explicitly of shape level', () => {
    for (const t of Object.keys(S2C_SPECS) as S2CMessageType[]) {
      expect(['full', 'shape']).toContain(validationLevel(t));
    }
    expect(validationLevel('session.welcome')).toBe('full');
    expect(validationLevel('wb.pointer')).toBe('full');
    expect(validationLevel('file.meta')).toBe('shape');
    expect(S2C_PAYLOAD_CHECKS['room.joined']).toBeTypeOf('function');
  });

  it('fixtures with senderId from a peer keep it, pushes have none', () => {
    const relay = decodeFrame(read(join(GOLDEN, 's2c/webrtc.ice/valid-min.json')));
    expect(relay.ok && relay.msg.senderId).toBeTruthy();
    const push = decodeFrame(read(join(GOLDEN, 's2c/lobby.admitted/valid-min.json')));
    expect(push.ok && push.msg.senderId).toBeUndefined();
  });
});

function name_is_budget(file: string): boolean {
  return file.endsWith('invalid-envelope-limit-plus-1.json');
}

describe('encode: C2S frames match the golden shapes', () => {
  const c2s = cases('c2s').filter((c) => c.name.startsWith('valid-'));

  it.each(c2s)('buildFrame reproduces c2s/$type/$name', ({ file, type, name }) => {
    const fixture = JSON.parse(read(file)) as Record<string, unknown>;
    const frame = buildFrame(type as C2SMessageType, fixture['payload'] as never, {
      id: fixture['id'] as string,
      timestamp: fixture['timestamp'] as number,
      roomId: fixture['roomId'] as string | undefined,
      targetPeerId: fixture['targetPeerId'] as string | undefined,
    });
    // the client sets neither senderId nor ackOf, and the member order is the one of the fixtures
    expect(JSON.parse(JSON.stringify(frame))).toEqual(fixture);
    if (name === 'valid-min') {
      // small fixtures keep the natural member order (the large ones are stored key-sorted)
      expect(Object.keys(frame)).toEqual(Object.keys(fixture));
    }
    const text = serializeFrame(frame);
    expect(utf8Length(text)).toBeLessThanOrEqual(C2S_SPECS[type as C2SMessageType].maxBytes);
  });

  it('refuses to serialize a frame over the budget of its type', () => {
    const frame = buildFrame('webrtc.ice', { gen: 1, candidate: 'x'.repeat(3000) }, { id: ID, timestamp: 1, targetPeerId: PEER, roomId: 'r' });
    expect(() => serializeFrame(frame)).toThrow(/protocol.too_large|over 2048/);
  });
});

describe('decodeFrame: stages of the pipeline', () => {
  const base = { id: ID, type: 'session.pong', payload: { serverTime: 1 }, timestamp: 5 };
  const enc = (o: unknown): string => JSON.stringify(o);

  it('rejects bad JSON, non objects and garbage', () => {
    expect(decodeFrame('{nope')).toMatchObject({ ok: false, code: 'protocol.bad_json' });
    expect(decodeFrame('[1,2]')).toMatchObject({ ok: false, code: 'protocol.invalid_envelope' });
    expect(decodeFrame('"x"')).toMatchObject({ ok: false, code: 'protocol.invalid_envelope' });
    expect(decodeFrame('')).toMatchObject({ ok: false, code: 'protocol.bad_json' });
  });

  it('rejects malformed envelopes', () => {
    expect(decodeFrame(enc({ ...base, id: 'nope' }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/id' });
    expect(decodeFrame(enc({ ...base, id: undefined }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/id' });
    expect(decodeFrame(enc({ ...base, timestamp: 1.5 }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/timestamp' });
    expect(decodeFrame(enc({ ...base, timestamp: '5' }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/timestamp' });
    expect(decodeFrame(enc({ ...base, type: 'Bad Type' }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/type' });
    expect(decodeFrame(enc({ ...base, roomId: 'a..b' }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/roomId' });
    expect(decodeFrame(enc({ ...base, roomId: 'x'.repeat(65) }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/roomId' });
    expect(decodeFrame(enc({ ...base, ackOf: 'x' }))).toMatchObject({ code: 'protocol.invalid_envelope', field: '/ackOf' });
  });

  it('normalises an absent payload to {} and drops unknown top-level members', () => {
    const r = decodeFrame(enc({ id: ID, type: 'file.abort', senderId: PEER, timestamp: 1, extra: 'x' }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.msg.payload).toEqual({});
      expect('extra' in r.msg).toBe(false);
    }
  });

  it('reports unknown types (ignored by the caller) and null payloads', () => {
    expect(decodeFrame(enc({ ...base, type: 'future.thing' }))).toMatchObject({ ok: false, code: 'protocol.unknown_type', type: 'future.thing' });
    expect(decodeFrame(enc({ ...base, payload: null }))).toMatchObject({ ok: false, code: 'protocol.invalid_envelope', field: '/payload' });
    expect(decodeFrame(enc({ ...base, payload: [] }))).toMatchObject({ ok: false, code: 'protocol.invalid_envelope' });
  });

  it('an ack needs ackOf; an error code outside the registry degrades to internal', () => {
    expect(decodeFrame(enc({ id: ID, type: 'ack', payload: { ok: true }, timestamp: 1 }))).toMatchObject({ field: '/ackOf' });
    const r = decodeFrame(enc({ id: ID, type: 'ack', ackOf: PEER, payload: { ok: false, error: { code: 'future.code', message: 'm' } }, timestamp: 1 }));
    expect(r.ok && r.msg.type === 'ack' && r.msg.payload.error?.code).toBe('internal');
  });

  it('server-origin types never carry a senderId; relays must, and are not ours or for someone else', () => {
    expect(decodeFrame(enc({ ...base, senderId: PEER }))).toMatchObject({ ok: false, field: '/senderId' });
    const ice = { id: ID, type: 'webrtc.ice', roomId: 'r', senderId: PEER, targetPeerId: '0190a5c2-7e00-7000-8000-000000000009', payload: { gen: 1, candidate: '' }, timestamp: 1 };
    expect(decodeFrame(enc(ice), { selfPeerId: '0190a5c2-7e00-7000-8000-000000000009' }).ok).toBe(true);
    expect(decodeFrame(enc(ice), { selfPeerId: '0190a5c2-7e00-7000-8000-00000000000a' })).toMatchObject({ field: '/targetPeerId' });
    expect(decodeFrame(enc(ice), { selfPeerId: PEER })).toMatchObject({ field: '/senderId' });
    expect(decodeFrame(enc({ ...ice, senderId: undefined }))).toMatchObject({ field: '/senderId' });
  });

  it('enforces the byte budget of the type exactly (ai.done: 1 MiB)', () => {
    const budget = S2C_SPECS['ai.done'].maxBytes;
    const frame = (n: number): string =>
      enc({ id: ID, type: 'ai.done', payload: { requestId: PEER, finishReason: 'stop', requestedBy: PEER, text: 'a'.repeat(n) }, timestamp: 1 });
    const overhead = utf8Length(frame(0));
    expect(decodeFrame(frame(budget - overhead)).ok).toBe(true);
    expect(decodeFrame(frame(budget - overhead + 1))).toMatchObject({ ok: false, code: 'protocol.too_large', type: 'ai.done' });
  });

  it('counts bytes, not characters, against the budget', () => {
    const budget = S2C_SPECS['file.abort'].maxBytes;
    const n = Math.floor(budget / 2) - 20;
    const raw = enc({ id: ID, type: 'file.abort', senderId: PEER, payload: { s: 'é'.repeat(n) }, timestamp: 1 });
    expect(raw.length).toBeLessThan(budget);
    expect(utf8Length(raw)).toBeGreaterThan(budget);
    expect(decodeFrame(raw)).toMatchObject({ ok: false, code: 'protocol.too_large' });
  });

  it('a frame over the global limit is refused before parsing', () => {
    expect(decodeFrame('x'.repeat(1_100_000))).toMatchObject({ ok: false, code: 'protocol.too_large' });
  });

  it('enforces the JSON depth (global 32, per type) before parsing and the token budget', () => {
    const deep = (d: number): string => `{"id":"${ID}","type":"file.abort","senderId":"${PEER}","payload":{"a":${'['.repeat(d)}${']'.repeat(d)}},"timestamp":1}`;
    expect(decodeFrame(deep(20)).ok).toBe(true);
    expect(decodeFrame(deep(40))).toMatchObject({ ok: false, code: 'protocol.bad_json' });
    // a raw 100k-deep text must not blow the stack
    expect(decodeFrame(`{"payload":${'['.repeat(100_000)}`)).toMatchObject({ ok: false, code: 'protocol.bad_json' });
    // wb.object.upsert has its own depth of 18
    expect(S2C_SPECS['wb.object.upsert'].maxDepth).toBe(18);
    const nested = (d: number): string =>
      `{"id":"${ID}","type":"wb.object.upsert","payload":{"objectId":"o","version":1,"authorId":"${PEER}","authorName":"x","object":${'{"a":'.repeat(d)}1${'}'.repeat(d)}},"timestamp":1}`;
    expect(decodeFrame(nested(10)).ok).toBe(true);
    expect(decodeFrame(nested(18))).toMatchObject({ ok: false, code: 'protocol.too_large' });
    const tokens = (n: number): string => enc({ id: ID, type: 'file.abort', senderId: PEER, payload: { a: new Array<number>(n).fill(1) }, timestamp: 1 });
    expect(decodeFrame(tokens(9000)).ok).toBe(true);
    expect(decodeFrame(tokens(S2C_SPECS['file.abort'].maxTokens + 1))).toMatchObject({ ok: false, code: 'protocol.too_large' });
  });

  it('ignores braces and brackets inside strings when scanning', () => {
    const raw = enc({ id: ID, type: 'file.abort', senderId: PEER, payload: { a: '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[\\"{{{{{{' }, timestamp: 1 });
    expect(decodeFrame(raw).ok).toBe(true);
  });
});

describe('payload checks (full level)', () => {
  const frame = (type: string, payload: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ id: ID, type, payload, timestamp: 1, ...extra });

  it('room.denied: a login URL must be relative to this origin', () => {
    expect(decodeFrame(frame('room.denied', { reason: 'unauthorized', loginUrl: '/login?next=/join/x' })).ok).toBe(true);
    for (const bad of ['https://evil.example/login', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
      expect(decodeFrame(frame('room.denied', { reason: 'unauthorized', loginUrl: bad })).ok, bad).toBe(false);
    }
    expect(decodeFrame(frame('room.denied', { reason: 'made-up' })).ok).toBe(false);
  });

  it('webrtc.offer: sdp must start with v=0 and stay under 60000 bytes; gen >= 1', () => {
    const ok = { gen: 1, sdp: 'v=0\r\n', transceivers: { '0': 'mic' } };
    const ev = { senderId: PEER, targetPeerId: '0190a5c2-7e00-7000-8000-000000000009' };
    expect(decodeFrame(frame('webrtc.offer', ok, ev)).ok).toBe(true);
    expect(decodeFrame(frame('webrtc.offer', { ...ok, gen: 0 }, ev)).ok).toBe(false);
    expect(decodeFrame(frame('webrtc.offer', { ...ok, sdp: 'x=0' }, ev)).ok).toBe(false);
    expect(decodeFrame(frame('webrtc.offer', { ...ok, sdp: 'v=0' + 'a'.repeat(60000) }, ev)).ok).toBe(false);
    expect(decodeFrame(frame('webrtc.offer', { ...ok, transceivers: { '0': 'laser' } }, ev)).ok).toBe(false);
  });

  it('session.welcome: ICE urls must be stun/turn schemes and the resume token 43 base64url chars', () => {
    const good = JSON.parse(read(join(GOLDEN, 's2c/session.welcome/valid-min.json'))) as { payload: Record<string, unknown> } & Record<string, unknown>;
    const withIce = (urls: string[]): string => JSON.stringify({ ...good, payload: { ...good.payload, ice: { servers: [{ urls }], transportPolicy: 'all', expiresAt: 1 } } });
    expect(decodeFrame(withIce(['turn:t.example:3478?transport=udp'])).ok).toBe(true);
    expect(decodeFrame(withIce(['javascript:alert(1)'])).ok).toBe(false);
    expect(decodeFrame(JSON.stringify({ ...good, payload: { ...good.payload, resumeToken: 'short' } })).ok).toBe(false);
  });

  it('chat.relay: sealed bodies are checked by shape, plain ones by ChatBody rules', () => {
    const ev = { senderId: PEER };
    const body = { msgId: PEER, text: 'ciao', kind: 'text', private: false };
    expect(decodeFrame(frame('chat.relay', { body }, ev)).ok).toBe(true);
    expect(decodeFrame(frame('chat.relay', { body: { ...body, text: '' } }, ev)).ok).toBe(false);
    expect(decodeFrame(frame('chat.relay', { body: { ...body, gifUrl: 'http://x/y.gif' } }, ev)).ok).toBe(false);
    expect(decodeFrame(frame('chat.relay', { body: { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(32), kid: 'a1b2c3d4' } }, ev)).ok).toBe(true);
    expect(decodeFrame(frame('chat.relay', { body: { enc: 'A256GCM', iv: 'short', ct: 'A'.repeat(32) } }, ev)).ok).toBe(false);
  });
});

describe('helpers', () => {
  it('uuidV7 has the canonical shape and sorts by time', () => {
    const rnd = new Uint8Array(10).fill(0xff);
    const a = uuidV7(1_700_000_000_000, rnd);
    const b = uuidV7(1_700_000_000_001, rnd);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
    expect(decodeFrame(JSON.stringify({ id: a, type: 'session.pong', payload: { serverTime: 1 }, timestamp: 1 })).ok).toBe(true);
  });

  it('counts code points and UTF-8 bytes', () => {
    expect(codePointLength('a😀b')).toBe(3);
    expect(utf8Length('a😀é')).toBe(1 + 4 + 2);
    expect(utf8Length('\ud800')).toBe(3);
  });
});

describe('structures the bindings consume are validated in full', () => {
  const fixture = (type: string, name = 'valid-min'): Record<string, unknown> =>
    JSON.parse(read(join(GOLDEN, `s2c/${type}/${name}.json`))) as Record<string, unknown>;
  const withPayload = (type: string, patch: (p: Record<string, unknown>) => void, name = 'valid-min'): string => {
    const f = fixture(type, name);
    patch(f['payload'] as Record<string, unknown>);
    return JSON.stringify(f);
  };
  const rejected = (raw: string): boolean => !decodeFrame(raw).ok;

  it('room.joined: malformed sub-structures are refused, not passed to the stores half-built', () => {
    const t = 'room.joined';
    expect(rejected(withPayload(t, (p) => (p['annotations'] = {})))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['annotations'] = { disabled: 'x', shapes: [], texts: [] })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['polls'] = [{}])))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['wb'] = {})))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['aiPolicy'] = { enabled: true })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['breakout'] = { active: true })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['player'] = { url: 'http://127.0.0.1/x.mp4', openedBy: PEER, openedAt: 1 })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['captions'] = { active: true })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['roomId'] = '../../evil')))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['mainRoomId'] = 'a~b1-0123456789ab')))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['wb'] = { ...(p['wb'] as object), objectCount: 5001 })))).toBe(true);
    expect(rejected(withPayload(t, (p) => (p['polls'] = new Array<unknown>(21).fill(null))))).toBe(true);
    // and the real fixtures with the optional parts present still pass
    for (const n of ['valid-min', 'valid-max', 'valid-unknown-member']) expect(decodeFrame(read(join(GOLDEN, `s2c/room.joined/${n}.json`))).ok).toBe(true);
  });

  it.each([
    ['breakout.state', (p: Record<string, unknown>) => (p['state'] = {})],
    ['poll.update', (p: Record<string, unknown>) => (p['poll'] = { id: 'x' })],
    ['poll.list', (p: Record<string, unknown>) => (p['polls'] = [{}])],
    ['poll.deleted', (p: Record<string, unknown>) => delete p['pollId']],
    ['wb.snapshot', (p: Record<string, unknown>) => delete p['version']],
    ['wb.object.upsert', (p: Record<string, unknown>) => (p['version'] = 'v')],
    ['wb.object.remove', (p: Record<string, unknown>) => delete p['version']],
    ['wb.action', (p: Record<string, unknown>) => delete p['version']],
    ['wb.action', (p: Record<string, unknown>) => (p['action'] = 'explode')],
    ['annotate.permissions', (p: Record<string, unknown>) => delete p['screenOwnerId']],
    ['player.open', (p: Record<string, unknown>) => (p['url'] = 'javascript:alert(1)')],
    ['caption.request_start', (p: Record<string, unknown>) => (p['language'] = 'not a tag')],
    ['room.timelimit.ended', (p: Record<string, unknown>) => delete p['disconnectAt']],
    ['ai.chunk', (p: Record<string, unknown>) => (p['seq'] = -1)],
    ['ai.done', (p: Record<string, unknown>) => (p['finishReason'] = 'whatever')],
    ['ai.error', (p: Record<string, unknown>) => delete p['message']],
    ['ai.policy', (p: Record<string, unknown>) => delete p['byokAllowed']],
  ])('%s: a malformed member is refused', (type, patch) => {
    expect(rejected(withPayload(type, patch))).toBe(true);
  });

  it('moderation.* with an empty body are declared of full level; shape-only types are exactly the listed ones', () => {
    for (const t of ['moderation.mute', 'moderation.hide', 'moderation.stop_screen'] as const) expect(validationLevel(t)).toBe('full');
    const shapeTypes = (Object.keys(S2C_SPECS) as S2CMessageType[]).filter((t) => validationLevel(t) === 'shape').sort();
    expect(shapeTypes).toEqual([...SHAPE_ONLY_TYPES].sort());
  });

  it('chat gifUrl: required with kind gif, forbidden otherwise, https and public host only', () => {
    const ev = { senderId: PEER };
    const frame = (body: Record<string, unknown>): string => JSON.stringify({ id: ID, type: 'chat.relay', payload: { body: { msgId: PEER, text: 'x', private: false, ...body } }, timestamp: 1, ...ev });
    expect(decodeFrame(frame({ kind: 'gif', gifUrl: 'https://media.example.com/a.gif' })).ok).toBe(true);
    expect(decodeFrame(frame({ kind: 'gif' })).ok).toBe(false);
    expect(decodeFrame(frame({ kind: 'text', gifUrl: 'https://media.example.com/a.gif' })).ok).toBe(false);
    expect(decodeFrame(frame({ kind: 'gif', gifUrl: 'https://localhost/a.gif' })).ok).toBe(false);
    expect(decodeFrame(frame({ kind: 'gif', gifUrl: 'http://media.example.com/a.gif' })).ok).toBe(false);
  });

  it('identity guards apply to every relay type of the registry: senderId required, not ours, target coherent', () => {
    const relays = (Object.keys(S2C_SPECS) as S2CMessageType[]).filter((t) => Object.hasOwn(C2S_SPECS, t) && C2S_SPECS[t as C2SMessageType].relay);
    expect(relays).toEqual(expect.arrayContaining(['webrtc.offer', 'chat.relay', 'moderation.mute', 'caption.relay', 'caption.request_start']));
    for (const t of relays) {
      const f = fixture(t);
      const self = typeof f['targetPeerId'] === 'string' ? f['targetPeerId'] : '0190a5c2-7e00-7000-8000-00000000f001';
      expect(decodeFrame(JSON.stringify(f), { selfPeerId: self }).ok, `${t} fixture`).toBe(true);
      const noSender = { ...f };
      delete noSender['senderId'];
      expect(decodeFrame(JSON.stringify(noSender), { selfPeerId: self }).ok, `${t} without senderId`).toBe(false);
      expect(decodeFrame(JSON.stringify({ ...f, senderId: self }), { selfPeerId: self }).ok, `${t} from ourselves`).toBe(false);
      expect(decodeFrame(JSON.stringify({ ...f, targetPeerId: '0190a5c2-7e00-7000-8000-00000000f0aa' }), { selfPeerId: self }).ok, `${t} for someone else`).toBe(false);
    }
  });
});

// ---- #clavis: seal and open hook (P4-T18) ---------------------------------------------------------------------------------

describe('createSealingRelayCodec', () => {
  const RAW = Uint8Array.from({ length: 32 }, (_, i) => i);
  const ROOM = 'ae-room-1';
  const OBJ = 'obj-1';
  const frame = (type: string, payload: unknown, id = ID): ClientToServer => ({ id, type, payload, timestamp: 1 }) as unknown as ClientToServer;
  /** What the server delivers: the same envelope plus the sender stamp. */
  const deliver = (f: ClientToServer, extra: Record<string, unknown> = {}): ServerToClient => ({ ...f, senderId: PEER, ...extra }) as unknown as ServerToClient;
  const body = (m: ServerToClient | ClientToServer | null): Record<string, unknown> => (m?.payload ?? {}) as unknown as Record<string, unknown>;
  const mk = async (raw = RAW) => ClavisKey.derive(raw, ROOM);
  const setup = async () => {
    const key = await mk();
    const failures: FieldFailureInfo[] = [];
    const codec = createSealingRelayCodec(key, { onFailure: (i) => failures.push(i) });
    return { key, codec, failures };
  };
  const roundTrip = async (codec: RelayCodec, f: ClientToServer, extra: Record<string, unknown> = {}) => {
    const wrapped = await codec.wrap?.(f);
    return { wrapped, opened: await codec.unwrap?.(deliver(wrapped as ClientToServer, extra)) };
  };

  const POINT = { x: 0.25, y: 0.5 };
  const samples: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
    ['chat.relay', { body: { msgId: PEER, text: 'ciao **mondo**', kind: 'text', private: false } }, 'body', {}],
    ['caption.relay', { body: { text: 'hello there', final: true, lang: 'en', at: 12 } }, 'body', {}],
    ['wb.object.upsert', { objectId: OBJ, object: { type: 'rect', left: 1, top: 2, width: 3, height: 4, fill: '#ff0000' } }, 'object', {}],
    ['annotate.stroke', { screenOwnerId: PEER, stroke: { points: [POINT], tool: 'pen', color: '#112233', width: 0.01 }, end: false }, 'stroke', {}],
    ['annotate.laser', { screenOwnerId: PEER, point: POINT, end: false }, 'point', {}],
    ['annotate.shape.create', { screenOwnerId: PEER, annotationId: 'a1', shape: { tool: 'arrow', color: '#112233', width: 0.01, points: [POINT, { x: 0.5, y: 0.5 }] } }, 'shape', {}],
    ['annotate.shape.move', { screenOwnerId: PEER, annotationId: 'a1', points: [POINT, { x: 0.75, y: 0.5 }] }, 'points', {}],
    [
      'annotate.text.create',
      {
        screenOwnerId: PEER,
        annotationId: 'a2',
        text: { text: 'note', x: 0.1, y: 0.2, color: '#112233', fontSize: 16, bold: false, italic: true, underline: false, strikethrough: false, boxWidth: 0.3, textAlign: 'left', backgroundColor: 'transparent', rotation: 0 },
      },
      'text',
      {},
    ],
    ['annotate.text.move', { screenOwnerId: PEER, annotationId: 'a2', pos: POINT }, 'pos', {}],
    ['file.meta', { transferId: 'a'.repeat(32), meta: { name: 'plan.pdf', size: 1234, mime: 'application/pdf', sha256: true } }, 'meta', {}],
    ['geo.grant', { requestId: PEER, position: { lat: 45.5, lon: 9.1, accuracy: 12, altitude: 120, timestamp: 1700000000000 } }, 'position', {}],
  ];

  it.each(samples)('%s: the member is sealed on the way out and opens to the same value', async (type, payload, member) => {
    const { codec } = await setup();
    const original = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    const { wrapped, opened } = await roundTrip(codec, frame(type, payload));
    const w = body(wrapped ?? null);
    expect(w[member]).toMatchObject({ enc: 'A256GCM', kid: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown });
    for (const k of Object.keys(payload)) if (k !== member) expect(w[k]).toEqual(payload[k]); // structural members stay plaintext
    expect(JSON.stringify(wrapped)).not.toContain('"ciao');
    expect(payload).toEqual(original); // the caller's object is untouched
    expect(body(opened ?? null)).toEqual(payload);
  });

  it('the wrapper passes the structural decode of the client (and what the server checks)', async () => {
    const { codec } = await setup();
    for (const i of [0, 1]) {
      const [type, payload] = samples[i] as (typeof samples)[number];
      const wrapped = (await codec.wrap?.(frame(type, payload))) as ClientToServer;
      const raw = JSON.stringify({ ...wrapped, senderId: PEER });
      const decoded = decodeFrame(raw);
      expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    }
  });

  it('types without sealed members are returned as they are', async () => {
    const { codec } = await setup();
    const f = frame('poll.vote', { pollId: PEER, option: 1 });
    expect(await codec.wrap?.(f)).toBe(f);
    const m = deliver(frame('poll.update', { poll: {} }));
    expect(await codec.unwrap?.(m)).toBe(m);
  });

  it('a sealed message moved to another envelope id, kind, annotation or object does not open', async () => {
    const { codec, failures } = await setup();
    const wrapped = (await codec.wrap?.(frame('chat.relay', samples[0]?.[1] ?? {}))) as ClientToServer;
    expect(await codec.unwrap?.(deliver({ ...wrapped, id: PEER }))).toBeNull(); // another message slot
    expect(await codec.unwrap?.(deliver({ ...wrapped, type: 'caption.relay' } as ClientToServer))).toBeNull(); // another kind
    expect(failures.map((f) => f.reason)).toEqual(['authentication', 'authentication']);
    expect(failures[0]).toEqual({ reason: 'authentication', type: 'chat.relay', senderId: PEER });

    const ann = (await codec.wrap?.(frame('annotate.shape.create', samples[5]?.[1] ?? {}))) as ClientToServer;
    const moved = { ...ann, payload: { ...body(ann), annotationId: 'a9' } } as ClientToServer;
    expect(await codec.unwrap?.(deliver(moved))).toBeNull();
    const obj = (await codec.wrap?.(frame('wb.object.upsert', samples[2]?.[1] ?? {}))) as ClientToServer;
    // a whiteboard upsert is delivered with the field inert (P5-T05): the sealed wrapper stays, nothing is opened
    const movedObj = body((await codec.unwrap?.(deliver({ ...obj, payload: { ...body(obj), objectId: 'obj-2' } } as ClientToServer))) ?? null);
    expect(movedObj['object']).toEqual(body(obj)['object']);
    expect(movedObj['objectId']).toBe('obj-2');
  });

  it('another key is reported as "other_key" with the sender; plaintext in a clavis room is refused', async () => {
    const { codec, failures } = await setup();
    const stranger = createSealingRelayCodec(await mk(Uint8Array.from({ length: 32 }, (_, i) => 99 + i)));
    const theirs = (await stranger.wrap?.(frame('chat.relay', samples[0]?.[1] ?? {}))) as ClientToServer;
    expect(await codec.unwrap?.(deliver(theirs))).toBeNull();
    expect(await codec.unwrap?.(deliver(frame('chat.relay', samples[0]?.[1] ?? {})))).toBeNull();
    expect(failures.map((f) => f.reason)).toEqual(['other_key', 'plaintext']);
    expect(failures.every((f) => f.senderId === PEER)).toBe(true);
  });

  it('a tampered ciphertext or a malformed wrapper is dropped, never thrown, with no partial content', async () => {
    const { codec } = await setup();
    const wrapped = (await codec.wrap?.(frame('chat.relay', samples[0]?.[1] ?? {}))) as ClientToServer;
    const sealed = body(wrapped)['body'] as { ct: string };
    const flipped = { ...sealed, ct: `${sealed.ct.startsWith('A') ? 'B' : 'A'}${sealed.ct.slice(1)}` };
    for (const bad of [flipped, { enc: 'A256GCM' }, 'text', null, []]) {
      const m = deliver({ ...wrapped, payload: { body: bad } } as ClientToServer);
      await expect(codec.unwrap?.(m)).resolves.toBeNull();
    }
  });

  it('the plaintext of an opened field passes the receiving-side validators (same limits as the unencrypted form)', async () => {
    const { key, codec, failures } = await setup();
    const sealedBy = async (type: string, binding: string, member: string, value: unknown, kind: 'chat' | 'wb' | 'annotate' | 'file' | 'geo' | 'caption', extra: Record<string, unknown> = {}) =>
      deliver(frame(type, { ...extra, [member]: await key.seal(kind, binding, value, 600 << 10) }));
    const ownerAnn = `${PEER}:a1`;
    const bad: ServerToClient[] = [
      await sealedBy('chat.relay', ID, 'body', { msgId: PEER, text: '', kind: 'text', private: false }, 'chat'),
      await sealedBy('chat.relay', ID, 'body', { msgId: PEER, text: 'x'.repeat(4001), kind: 'text', private: false }, 'chat'),
      await sealedBy('chat.relay', ID, 'body', { msgId: PEER, text: 'x', kind: 'gif', private: false }, 'chat'),
      await sealedBy('chat.relay', ID, 'body', { msgId: 'nope', text: 'x', kind: 'text', private: false }, 'chat'),
      await sealedBy('caption.relay', ID, 'body', { text: 'x', final: 'yes', at: 1 }, 'caption'),
      await sealedBy('annotate.laser', PEER, 'point', { x: 2, y: 0 }, 'annotate', { screenOwnerId: PEER, end: false }),
      await sealedBy('annotate.shape.create', ownerAnn, 'shape', { tool: 'laser', color: '#112233', width: 0.01, points: [POINT, POINT] }, 'annotate', { screenOwnerId: PEER, annotationId: 'a1' }),
      await sealedBy('annotate.shape.create', ownerAnn, 'shape', { tool: 'pencil', color: '#112233', width: 0.01, points: [POINT] }, 'annotate', { screenOwnerId: PEER, annotationId: 'a1' }),
      await sealedBy('file.meta', 'a'.repeat(32), 'meta', { name: '../etc/passwd', size: 1, mime: 'text/plain' }, 'file', { transferId: 'a'.repeat(32) }),
      await sealedBy('file.meta', 'a'.repeat(32), 'meta', { name: 'ok.txt', size: 0, mime: 'text/plain' }, 'file', { transferId: 'a'.repeat(32) }),
      await sealedBy('geo.grant', PEER, 'position', { lat: 91, lon: 0, accuracy: 1, timestamp: 1 }, 'geo', { requestId: PEER }),
    ];
    for (const m of bad) expect(await codec.unwrap?.(m), `${m.type} ${JSON.stringify(Object.values(m.payload)[0]).slice(0, 40)}`).toBeNull();
    expect(failures.map((f) => f.reason)).toEqual(bad.map(() => 'invalid'));
  });

  it('a whiteboard object that breaks the plaintext rules is delivered INERT (`{}`), with the version and the author intact: the content never shows and the version sequence has no hole', async () => {
    const { key, codec, failures } = await setup();
    const bads: unknown[] = [{ type: 'script' }, { type: 'rect', fill: 'javascript:alert(1)' }, { type: 'image', src: 'https://127.0.0.1/x.png' }, { type: 'rect', n: 1e16 }];
    for (const bad of bads) {
      const m = deliver(frame('wb.object.upsert', { objectId: OBJ, version: 7, authorId: PEER, authorName: 'A', object: await key.seal('wb', OBJ, bad, 600 << 10) }));
      const out = body((await codec.unwrap?.(m)) ?? null);
      expect(out).toEqual({ objectId: OBJ, version: 7, authorId: PEER, authorName: 'A', object: {} });
    }
    expect(failures.map((f) => f.reason)).toEqual(bads.map(() => 'invalid'));
  });

  it('opened text is normalised and the whiteboard object is sanitised', async () => {
    const { key, codec } = await setup();
    const chat = deliver(frame('chat.relay', { body: await key.seal('chat', ID, { msgId: PEER, text: '  a​b\u0007c  ', kind: 'text', private: false }, 16 << 10) }));
    expect(((body(await (codec.unwrap?.(chat) ?? null))['body'] ?? {}) as { text: string }).text).toBe('abc');
    const wb = deliver(frame('wb.object.upsert', { objectId: OBJ, object: await key.seal('wb', OBJ, { type: 'group', authorId: 'x', version: 9, wbId: 'y', objects: [{ type: 'text', text: 'hi​' }] }, 512 << 10) }));
    expect(body((await codec.unwrap?.(wb)) ?? null)['object']).toEqual({ type: 'group', objects: [{ type: 'text', text: 'hi' }] });
  });

  it('structure bounds are enforced on the opened JSON (depth)', async () => {
    const { key, codec } = await setup();
    let deep: unknown = { type: 'rect' };
    for (let i = 0; i < 30; i++) deep = { type: 'group', objects: [deep] };
    const m = deliver(frame('wb.object.upsert', { objectId: OBJ, version: 2, authorId: PEER, authorName: 'A', object: await key.seal('wb', OBJ, deep, 512 << 10) }));
    const out = body((await codec.unwrap?.(m)) ?? null);
    expect(out['object']).toEqual((m.payload as unknown as { object: unknown }).object); // still the sealed wrapper
    expect(out['version']).toBe(2);
  });

  it('a snapshot keeps the objects it cannot open as inert entries (the wrapper, with id, version and author); the others come through', async () => {
    const { key, codec, failures } = await setup();
    const stranger = await mk(Uint8Array.from({ length: 32 }, (_, i) => 7 + i));
    const obj = (id: string, k: ClavisKey) => k.seal('wb', id, { type: 'rect', left: id.length }, 512 << 10).then((object) => ({ objectId: id, object, version: 1, authorId: PEER, authorName: 'A' }));
    const objects = [await obj('o1', key), await obj('o2', stranger), await obj('o3', key)];
    const m = deliver(frame('wb.snapshot', { snapshotId: 's', version: 3, part: 1, parts: 1, objects }));
    const out = body((await codec.unwrap?.(m)) ?? null);
    const original = (m.payload as unknown as { objects: { object: unknown }[] }).objects;
    expect((out['objects'] as { objectId: string; object: unknown }[]).map((o) => [o.objectId, o.object])).toEqual([
      ['o1', { type: 'rect', left: 2 }],
      ['o2', original[1]?.object],
      ['o3', { type: 'rect', left: 2 }],
    ]);
    expect(failures.map((f) => f.reason)).toEqual(['other_key']);
    expect((m.payload as unknown as { objects: unknown[] }).objects).toHaveLength(3); // input untouched
  });

  it('room.joined: stored annotations are opened, an unreadable one is dropped, everything else is kept', async () => {
    const { key, codec } = await setup();
    const shape = { tool: 'pencil', color: '#112233', width: 0.01, points: [POINT, POINT] };
    const good = { screenOwnerId: PEER, annotationId: 'a1', drawerId: PEER, shape: await key.seal('annotate', `${PEER}:a1`, shape, 160 << 10) };
    const moved = { screenOwnerId: PEER, annotationId: 'a2', drawerId: PEER, shape: good.shape };
    const joined = deliver(frame('room.joined', { annotations: { disabled: [], shapes: [good, moved], texts: [] }, other: 1 }));
    const out = body((await codec.unwrap?.(joined)) ?? null);
    expect((out['annotations'] as { shapes: { annotationId: string; shape: unknown }[] }).shapes).toEqual([{ screenOwnerId: PEER, annotationId: 'a1', drawerId: PEER, shape }]);
    expect(out['other']).toBe(1);
    const plain = deliver(frame('room.joined', { annotations: { disabled: [], shapes: [], texts: [] } }));
    expect(await codec.unwrap?.(plain)).toBe(plain);
  });

  it('wrap refuses (nothing is sent) a field over the limit of its type, a pre-sealed field and a missing binding', async () => {
    const { codec } = await setup();
    await expect(codec.wrap?.(frame('chat.relay', { body: { msgId: PEER, text: 'x'.repeat(20000), kind: 'text', private: false } }))).rejects.toThrow('size limit');
    await expect(codec.wrap?.(frame('caption.relay', { body: { text: 'x'.repeat(9000), final: true, at: 1 } }))).rejects.toThrow('size limit');
    await expect(codec.wrap?.(frame('geo.grant', { position: { lat: 1 } }))).rejects.toThrow('binding');
    const once = (await codec.wrap?.(frame('geo.grant', { requestId: PEER, position: { lat: 1 } }))) as ClientToServer;
    await expect(codec.wrap?.(once)).rejects.toThrow('already sealed');
  });

  it('a shape with 2048 points fits the 160 KiB limit sealed', async () => {
    const { codec } = await setup();
    const points = Array.from({ length: 2048 }, (_, i) => ({ x: (0.1234567890123456 * ((i % 8) + 1)) / 9, y: 0.9876543210987654 / (1 + (i % 9)) }));
    const f = frame('annotate.shape.create', { screenOwnerId: PEER, annotationId: 'a1', shape: { tool: 'pencil', color: '#112233', width: 0.01, points } });
    const { wrapped, opened } = await roundTrip(codec, f);
    expect(opened).not.toBeNull();
    expect(JSON.stringify(wrapped).length).toBeLessThan(C2S_SPECS['annotate.shape.create'].maxBytes);
    expect(() => serializeFrame(wrapped as ClientToServer)).not.toThrow();
  });

  it('decodeFrame + unwrap on a sealed chat relay delivers the plaintext body', async () => {
    const { codec } = await setup();
    const wrapped = (await codec.wrap?.(frame('chat.relay', samples[0]?.[1] ?? {}))) as ClientToServer;
    const decoded = decodeFrame(JSON.stringify({ ...wrapped, senderId: PEER }));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(body((await codec.unwrap?.(decoded.msg)) ?? null)['body']).toEqual((samples[0]?.[1] ?? {})['body']);
  });

  it('a whiteboard object cannot reach the prototype chain through __proto__, constructor or prototype', async () => {
    const { key, codec } = await setup();
    const hostile = JSON.parse('{"type":"group","__proto__":{"polluted":1},"constructor":{"prototype":{"x":1}},"prototype":1,"objects":[{"type":"rect","__proto__":{"polluted":2}}],"nested":{"__proto__":{"polluted":3},"ok":1}}') as unknown;
    const m = deliver(frame('wb.object.upsert', { objectId: OBJ, object: await key.seal('wb', OBJ, hostile, 512 << 10) }));
    const out = body((await codec.unwrap?.(m)) ?? null)['object'] as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.keys(out).sort()).toEqual(['nested', 'objects', 'type']);
    expect(Object.getPrototypeOf(out['nested'])).toBe(Object.prototype);
    expect(Object.keys(out['nested'] as object)).toEqual(['ok']);
    expect(Object.keys((out['objects'] as object[])[0] ?? {})).toEqual(['type']);
  });

  it('a body that overflows the depth budget is refused on the decrypted text, and only that entry of a snapshot is left inert', async () => {
    const { key, codec, failures } = await setup();
    let deep: unknown = { type: 'rect' };
    for (let i = 0; i < 30; i++) deep = { type: 'group', objects: [deep] };
    const o = async (id: string, v: unknown) => ({ objectId: id, object: await key.seal('wb', id, v, 512 << 10), version: 1, authorId: PEER, authorName: 'A' });
    const m = deliver(frame('wb.snapshot', { snapshotId: 's', version: 1, part: 1, parts: 1, objects: [await o('ok', { type: 'rect' }), await o('deep', deep)] }));
    const out = body((await codec.unwrap?.(m)) ?? null)['objects'] as { objectId: string }[];
    expect(out.map((x) => x.objectId)).toEqual(['ok', 'deep']);
    expect((out[1] as unknown as { object: { enc?: string } }).object.enc).toBe('A256GCM');
    expect(failures.map((f) => f.reason)).toEqual(['too_large']);
  });
});

describe('wb plaintext lists match the Go source', () => {
  const go = readFileSync(join(import.meta.dirname, '../../../../backend/internal/protocol/wb.go'), 'utf8');
  const listOf = (name: string): string[] => {
    const m = new RegExp(`${name} = (?:\\[\\]string)?\\{([^}]*)\\}`).exec(go) ?? new RegExp(`var ${name} = \\[\\]string\\{([^}]*)\\}`).exec(go);
    if (m === null) throw new Error(`${name} not found in wb.go`);
    return [...(m[1] ?? '').matchAll(/"([^"]*)"/g)].map((x) => x[1] ?? '');
  };
  it('WbObjectTypes, WbNestedTypes, WbReservedKeys and the loadable scheme prefixes are identical', () => {
    expect([...WB_LISTS.types]).toEqual(listOf('WbObjectTypes'));
    expect([...WB_LISTS.nestedLower]).toEqual(listOf('WbNestedTypes').map((t) => t.toLowerCase()));
    expect([...WB_LISTS.reserved]).toEqual(listOf('WbReservedKeys'));
    expect([...WB_LISTS.loadable]).toEqual(listOf('loadableSchemePrefixes'));
  });
});
