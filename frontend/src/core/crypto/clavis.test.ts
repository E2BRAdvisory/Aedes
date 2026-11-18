import { createCipheriv, createHash, hkdfSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  CLAVIS_STORAGE_PREFIX,
  ClavisKey,
  aadFor,
  b64urlDecode,
  b64urlEncode,
  parseClavisValue,
  parseSealed,
  readClavisFragment,
  type FragmentEnv,
} from './clavis';

const RAW = Uint8Array.from({ length: 32 }, (_, i) => i);
const KEY_TEXT = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const ROOM = 'ae-room-1';
const MSG = '0190a5c2-7e00-7000-8000-0000000000a1';
const IV = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);

// vectors produced by node:crypto (independent of the module under test)
const V = {
  fingerprint: '6f46 abcb 7b36 2371',
  kid: '6f46abcb',
  iv: 'oKGio6Slpqeoqaqr',
  ct: 'QMSj2uA1xiNZvWNTyzGA034zo13hu-JgHyy0ipd24mzTBXeuDa8CZg',
};

const fixedIv =
  (iv: Uint8Array = IV) =>
  (b: Uint8Array): void => {
    b.set(iv);
  };

describe('base64url', () => {
  it('round-trips every length and is strict', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      expect(b64urlDecode(b64urlEncode(bytes))).toEqual(bytes);
    }
    expect(b64urlEncode(RAW)).toBe(KEY_TEXT);
    expect(b64urlDecode('AB==')).toBeNull(); // padding
    expect(b64urlDecode('A+B/')).toBeNull(); // standard alphabet
    expect(b64urlDecode('AB')).toBeNull(); // non-canonical trailing bits (B has low bits set)
    expect(b64urlDecode('A')).toBeNull();
  });

  it('parseClavisValue accepts exactly 32 canonical bytes', () => {
    expect(parseClavisValue(KEY_TEXT)).toEqual(RAW);
    for (const bad of ['', 'short', `${KEY_TEXT}A`, KEY_TEXT.slice(1), `${KEY_TEXT.slice(0, 42)}B`, `${KEY_TEXT.slice(0, 42)}=`, KEY_TEXT.replace('A', '+')]) {
      expect(parseClavisValue(bad), bad).toBeNull();
    }
  });
});

describe('derivation (01 section 4.8, 02 section 2.6)', () => {
  it('matches the independent HKDF/SHA-256 computation: fingerprint and kid', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    expect(k.fingerprint).toBe(V.fingerprint);
    expect(k.kid).toBe(V.kid);
    const relay = Buffer.from(hkdfSync('sha256', RAW, Buffer.from(ROOM), 'aedes/v1/relay', 32));
    const fp = createHash('sha256').update(relay).digest().subarray(0, 8).toString('hex');
    expect(k.fingerprint.replaceAll(' ', '')).toBe(fp);
    expect(k.kid).toBe(fp.slice(0, 8));
  });

  it('the salt is the main room id: another room gives another fingerprint', async () => {
    const other = await ClavisKey.derive(RAW, 'ae-room-2');
    expect(other.fingerprint).not.toBe(V.fingerprint);
  });

  it('keys are imported non-extractable and the raw relay bits are wiped', async () => {
    const subtle = crypto.subtle;
    const imports: { format: string; extractable: boolean; usages: readonly string[] }[] = [];
    const wrapped = new Proxy(subtle, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop === 'importKey') {
          return (format: string, data: BufferSource, alg: unknown, extractable: boolean, usages: string[]) => {
            imports.push({ format, extractable, usages });
            return subtle.importKey(format as 'raw', data, alg as AlgorithmIdentifier, extractable, usages as KeyUsage[]);
          };
        }
        if (prop === 'deriveKey') {
          return (alg: HkdfParams, base: CryptoKey, derived: HmacKeyGenParams, extractable: boolean, usages: KeyUsage[]) => {
            imports.push({ format: 'derive', extractable, usages });
            return subtle.deriveKey(alg, base, derived, extractable, usages);
          };
        }
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await ClavisKey.derive(RAW, ROOM, { subtle: wrapped });
    expect(imports.length).toBeGreaterThanOrEqual(3);
    expect(imports.every((i) => !i.extractable)).toBe(true);
  });

  it('rejects a key that is not 32 bytes', async () => {
    await expect(ClavisKey.derive(new Uint8Array(31), ROOM)).rejects.toThrow();
  });
});

describe('AAD and the sealed envelope', () => {
  it('AAD is aedes/v1|kind|mainRoomId|bindingId', () => {
    expect(new TextDecoder().decode(aadFor('chat', ROOM, MSG))).toBe(`aedes/v1|chat|${ROOM}|${MSG}`);
    expect(new TextDecoder().decode(aadFor('annotate', ROOM, 'owner:ann'))).toBe(`aedes/v1|annotate|${ROOM}|owner:ann`);
  });

  it('produces the expected wrapper for a fixed key, IV and binding (and node:crypto agrees)', async () => {
    const k = await ClavisKey.derive(RAW, ROOM, { random: fixedIv() });
    const sealed = await k.seal('chat', MSG, { hello: 'wörld', n: 1 }, 16 << 10);
    expect(sealed).toEqual({ enc: 'A256GCM', iv: V.iv, ct: V.ct, kid: V.kid });
    expect(Object.keys(sealed)).toEqual(['enc', 'iv', 'ct', 'kid']);
    // independent computation
    const relay = Buffer.from(hkdfSync('sha256', RAW, Buffer.from(ROOM), 'aedes/v1/relay', 32));
    const c = createCipheriv('aes-256-gcm', relay, Buffer.from(IV), { authTagLength: 16 });
    c.setAAD(Buffer.from(`aedes/v1|chat|${ROOM}|${MSG}`));
    const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify({ hello: 'wörld', n: 1 }))), c.final(), c.getAuthTag()]);
    expect(sealed.ct).toBe(ct.toString('base64url'));
  });

  it('round-trips and opens a node:crypto vector', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const r = await k.open('chat', MSG, { enc: 'A256GCM', iv: V.iv, ct: V.ct, kid: V.kid }, 16 << 10);
    expect(r).toEqual({ ok: true, value: { hello: 'wörld', n: 1 } });
    const again = await k.open('chat', MSG, await k.seal('chat', MSG, [1, { a: 'è' }], 1 << 14), 1 << 14);
    expect(again).toEqual({ ok: true, value: [1, { a: 'è' }] });
  });

  it('a sealed value moved to another kind, room or binding does not open', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const sealed = await k.seal('chat', MSG, { x: 1 }, 1 << 14);
    expect(await k.open('caption', MSG, sealed, 1 << 14)).toEqual({ ok: false, reason: 'authentication' });
    expect(await k.open('chat', `${MSG}x`, sealed, 1 << 14)).toEqual({ ok: false, reason: 'authentication' });
    const elsewhere = await ClavisKey.derive(RAW, 'ae-room-2');
    // same clavis, other room: a different K_relay, so the kid differs
    expect(await elsewhere.open('chat', MSG, sealed, 1 << 14)).toEqual({ ok: false, reason: 'other_key' });
    expect((await k.open('chat', MSG, sealed, 1 << 14)).ok).toBe(true);
  });

  it('a wrong key is "other_key" through the kid, and tampering with each member fails', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const stranger = await ClavisKey.derive(Uint8Array.from({ length: 32 }, (_, i) => 255 - i), ROOM);
    const sealed = await k.seal('chat', MSG, { x: 1 }, 1 << 14);
    expect(await stranger.open('chat', MSG, sealed, 1 << 14)).toEqual({ ok: false, reason: 'other_key' });
    const noKid = { enc: sealed.enc, iv: sealed.iv, ct: sealed.ct };
    expect(await stranger.open('chat', MSG, noKid, 1 << 14)).toEqual({ ok: false, reason: 'authentication' });

    const flip = (s: string, at: number): string => s.slice(0, at) + (s.charAt(at) === 'A' ? 'B' : 'A') + s.slice(at + 1);
    const ctBytes = b64urlDecode(sealed.ct) ?? new Uint8Array();
    const cases: Record<string, unknown> = {
      'enc': { ...sealed, enc: 'A128GCM' },
      'iv bit': { ...sealed, iv: flip(sealed.iv, 3) },
      'iv short': { ...sealed, iv: sealed.iv.slice(0, 12) },
      'ct first': { ...sealed, ct: flip(sealed.ct, 0) },
      'ct last char': { ...sealed, ct: flip(sealed.ct, sealed.ct.length - 2) },
      'ct truncated': { ...sealed, ct: sealed.ct.slice(0, sealed.ct.length - 4) },
      'ct too short': { ...sealed, ct: b64urlEncode(ctBytes.subarray(0, 8)) },
      'kid case': { ...sealed, kid: sealed.kid?.toUpperCase() },
      'kid length': { ...sealed, kid: '6f46' },
      'not an object': 'A256GCM',
      'array': [],
      'null': null,
      'iv type': { ...sealed, iv: 12 },
    };
    for (const [name, field] of Object.entries(cases)) {
      const r = await k.open('chat', MSG, field, 1 << 14);
      expect(r.ok, name).toBe(false);
    }
    // the flipped-tag cases are authentication failures, not malformed
    expect(await k.open('chat', MSG, cases['ct first'], 1 << 14)).toEqual({ ok: false, reason: 'authentication' });
    expect(await k.open('chat', MSG, cases['iv bit'], 1 << 14)).toEqual({ ok: false, reason: 'authentication' });
  });

  it('size limits apply on both sides', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    await expect(k.seal('chat', MSG, 'x'.repeat(2000), 1024)).rejects.toThrow('size limit');
    const sealed = await k.seal('chat', MSG, 'x'.repeat(2000), 1 << 14);
    expect(await k.open('chat', MSG, sealed, 1024)).toEqual({ ok: false, reason: 'too_large' });
    await expect(k.seal('chat', MSG, undefined, 1024)).rejects.toThrow();
  });

  it('plaintext that is not JSON (sealed by a hostile peer with the key) is "malformed"', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const relay = Buffer.from(hkdfSync('sha256', RAW, Buffer.from(ROOM), 'aedes/v1/relay', 32));
    const c = createCipheriv('aes-256-gcm', relay, Buffer.from(IV), { authTagLength: 16 });
    c.setAAD(Buffer.from(`aedes/v1|chat|${ROOM}|${MSG}`));
    const ct = Buffer.concat([c.update(Buffer.from('not json')), c.final(), c.getAuthTag()]);
    expect(await k.open('chat', MSG, { enc: 'A256GCM', iv: b64urlEncode(IV), ct: ct.toString('base64url') }, 1 << 14)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('nonces', () => {
  it('a thousand seals use a thousand distinct IVs', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const ivs = new Set<string>();
    for (let i = 0; i < 1000; i++) ivs.add((await k.seal('geo', 'r', { i }, 1 << 12)).iv);
    expect(ivs.size).toBe(1000);
  });

  it('a repeated draw of the random source is discarded; a source that only repeats makes seal throw', async () => {
    let calls = 0;
    const k = await ClavisKey.derive(RAW, ROOM, {
      random: (b) => {
        calls++;
        b.set(calls <= 2 ? IV : Uint8Array.from({ length: 12 }, (_, i) => i + calls));
      },
    });
    const a = await k.seal('geo', 'r', 1, 1 << 12);
    const b = await k.seal('geo', 'r', 2, 1 << 12);
    expect(a.iv).toBe(V.iv);
    expect(b.iv).not.toBe(a.iv);
    const stuck = await ClavisKey.derive(RAW, ROOM, { random: fixedIv() });
    await stuck.seal('geo', 'r', 1, 1 << 12);
    await expect(stuck.seal('geo', 'r', 2, 1 << 12)).rejects.toThrow('nonces');
  });

  it('uses getRandomValues by default', async () => {
    const spy = vi.spyOn(crypto, 'getRandomValues');
    const k = await ClavisKey.derive(RAW, ROOM);
    await k.seal('geo', 'r', 1, 1 << 12);
    expect(spy).toHaveBeenCalled();
  });
});

describe('open never throws (light fuzz)', () => {
  it('random and hostile inputs only produce a reason', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    let seed = 12345;
    const rnd = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/= ';
    const text = (n: number): string => Array.from({ length: n }, () => chars.charAt(rnd(chars.length))).join('');
    const values: unknown[] = [undefined, null, 0, 'x', [], {}, { enc: 'A256GCM' }, { enc: 'A256GCM', iv: {}, ct: [] }, Object.create(null), () => 1, Symbol.iterator.toString()];
    for (let i = 0; i < 300; i++) {
      values.push({ enc: 'A256GCM', iv: text(16), ct: text(22 + rnd(80)), ...(rnd(2) === 0 ? { kid: text(8) } : {}) });
      values.push({ enc: text(5), iv: text(rnd(20)), ct: text(rnd(60)), kid: text(rnd(10)) });
    }
    const tricky = { enc: 'A256GCM', iv: b64urlEncode(IV), get ct(): string { throw new Error('getter'); } };
    values.push(tricky);
    for (const v of values) {
      const r = await k.open('chat', MSG, v, 1 << 14);
      expect(r.ok).toBe(false);
    }
  });

  it('parseSealed mirrors the server shape check', () => {
    expect(parseSealed({ enc: 'A256GCM', iv: V.iv, ct: V.ct, kid: V.kid })).not.toBeNull();
    expect(parseSealed({ enc: 'A256GCM', iv: V.iv, ct: V.ct })).not.toBeNull();
    expect(parseSealed({ enc: 'A256GCM', iv: V.iv, ct: 'AAAA' })).toBeNull();
  });
});

describe('fingerprint HMAC', () => {
  it('signs with K_fp (node:crypto agrees) and verifies through subtle.verify', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const data = new TextEncoder().encode('A\nB\na=fingerprint:sha-256 AA:BB');
    const tag = await k.signFingerprint(data);
    expect(tag).toBe('sXn2cRG_iAsjCI7yhr_kkbVNPttYngYnXmKZyOtukac');
    expect(await k.verifyFingerprint(tag, data)).toBe(true);
    expect(await k.verifyFingerprint(tag, new TextEncoder().encode('B\nA\na=fingerprint:sha-256 AA:BB'))).toBe(false);
    expect(await k.verifyFingerprint('', data)).toBe(false);
    expect(await k.verifyFingerprint('AAAA', data)).toBe(false);
    expect(await k.verifyFingerprint(`${tag}A`, data)).toBe(false);
  });

  it('compares through crypto.subtle.verify, never by string equality', async () => {
    const verify = vi.spyOn(crypto.subtle, 'verify');
    const k = await ClavisKey.derive(RAW, ROOM);
    const data = new TextEncoder().encode('x');
    await k.verifyFingerprint(await k.signFingerprint(data), data);
    expect(verify).toHaveBeenCalledTimes(1);
  });
});

// ---- the fragment ----------------------------------------------------------------------------------------------------

function makeEnv(hash: string, pathname = `/join/${ROOM}`, search = '', stored: Record<string, string> = {}) {
  const calls: string[] = [];
  const store = new Map(Object.entries(stored));
  const env: FragmentEnv = {
    location: { hash, pathname, search },
    history: {
      state: { s: 1 },
      replaceState: vi.fn((_s: unknown, _t: string, url?: string | URL | null) => {
        calls.push(`replace:${String(url)}`);
      }),
    },
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        calls.push(`set:${k}`);
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    },
  };
  return { env, calls, store };
}

describe('readClavisFragment', () => {
  it('reads the key, removes it from the address bar FIRST and keeps it in sessionStorage', () => {
    const { env, calls, store } = makeEnv(`#clavis=${KEY_TEXT}`, `/join/${ROOM}`, '?name=Al');
    const out = readClavisFragment(env, ROOM);
    expect(out.status).toBe('ok');
    if (out.status === 'ok') expect(out.bytes).toEqual(RAW);
    expect(calls[0]).toBe(`replace:/join/${ROOM}?name=Al`);
    expect(calls[1]).toBe(`set:${CLAVIS_STORAGE_PREFIX}${ROOM}`);
    expect(JSON.stringify(calls[0])).not.toContain(KEY_TEXT);
    expect(store.get(`${CLAVIS_STORAGE_PREFIX}${ROOM}`)).toBe(KEY_TEXT);
    expect(env.history.replaceState).toHaveBeenCalledWith({ s: 1 }, '', `/join/${ROOM}?name=Al`);
  });

  it('keeps the other members of the fragment', () => {
    const { env } = makeEnv(`#a=1&clavis=${KEY_TEXT}&b=2`);
    readClavisFragment(env, ROOM);
    expect(env.history.replaceState).toHaveBeenCalledWith({ s: 1 }, '', `/join/${ROOM}#a=1&b=2`);
  });

  it('a malformed key is dropped from the address bar, never stored, and reported as invalid', () => {
    for (const bad of ['short', `${KEY_TEXT}AA`, KEY_TEXT.replace('A', '*'), '']) {
      const { env, store } = makeEnv(`#clavis=${bad}`);
      expect(readClavisFragment(env, ROOM)).toEqual({ status: 'invalid' });
      expect(env.history.replaceState).toHaveBeenCalledWith({ s: 1 }, '', `/join/${ROOM}`);
      expect(store.size).toBe(0);
    }
  });

  it('without a room id the fragment is removed and ignored', () => {
    const { env, store } = makeEnv(`#clavis=${KEY_TEXT}`, '/');
    expect(readClavisFragment(env, null)).toEqual({ status: 'invalid' });
    expect(store.size).toBe(0);
  });

  it('a reload (no fragment) recovers the key of this room only', () => {
    const { env } = makeEnv('', `/join/${ROOM}`, '', { [`${CLAVIS_STORAGE_PREFIX}${ROOM}`]: KEY_TEXT });
    const out = readClavisFragment(env, ROOM);
    expect(out.status === 'ok' && out.source).toBe('session');
    expect(env.history.replaceState).not.toHaveBeenCalled();
    expect(readClavisFragment(env, 'other-room')).toEqual({ status: 'absent' });
  });

  it('a corrupt stored entry is discarded', () => {
    const { env, store } = makeEnv('', '/', '', { [`${CLAVIS_STORAGE_PREFIX}${ROOM}`]: 'garbage' });
    expect(readClavisFragment(env, ROOM)).toEqual({ status: 'absent' });
    expect(store.size).toBe(0);
  });

  it('works when storage throws or is missing', () => {
    const { env } = makeEnv(`#clavis=${KEY_TEXT}`);
    const throwing: FragmentEnv = {
      ...env,
      storage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('quota');
        },
        removeItem: () => undefined,
      },
    };
    expect(readClavisFragment(throwing, ROOM).status).toBe('ok');
    expect(readClavisFragment({ ...env, storage: null }, ROOM).status).toBe('ok');
  });

  it('no fragment and no stored key: absent, nothing touched', () => {
    const { env, calls } = makeEnv('');
    expect(readClavisFragment(env, ROOM)).toEqual({ status: 'absent' });
    expect(calls).toEqual([]);
  });
});

describe('budget on the decrypted text (before JSON.parse)', () => {
  it('a deeply nested plaintext is refused without being parsed', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const relay = Buffer.from(hkdfSync('sha256', RAW, Buffer.from(ROOM), 'aedes/v1/relay', 32));
    const text = '['.repeat(5000) + ']'.repeat(5000);
    const c = createCipheriv('aes-256-gcm', relay, Buffer.from(IV), { authTagLength: 16 });
    c.setAAD(Buffer.from(`aedes/v1|wb|${ROOM}|o1`));
    const ct = Buffer.concat([c.update(Buffer.from(text)), c.final(), c.getAuthTag()]);
    const sealed = { enc: 'A256GCM', iv: b64urlEncode(IV), ct: ct.toString('base64url') };
    const parse = vi.spyOn(JSON, 'parse');
    expect(await k.open('wb', 'o1', sealed, 1 << 20, { depthMax: 16, tokensMax: 100_000 })).toEqual({ ok: false, reason: 'too_large' });
    expect(parse.mock.calls.some((a) => a[0] === text)).toBe(false);
    parse.mockRestore();
    expect((await k.open('wb', 'o1', sealed, 1 << 20, { depthMax: 10_000, tokensMax: 100_000 })).ok).toBe(true);
  });
});
