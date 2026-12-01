import { describe, expect, it } from 'vitest';

import { CLAVIS_FRAGMENT_KEY } from '../core/crypto/clavis';
import { buildJoinUrl, clavisFragment, defaultTri, DURATION_MAX_MIN, DURATION_PRESETS_MIN, formatDurationParam, parseCustomMinutes, type CustomizeOptions } from './customizeRoom';
import { DURATION_MAX_SEC, parseJoinParams } from './joinParams';
import { generateClavis } from './slug';

const base = (over: Partial<CustomizeOptions> = {}): CustomizeOptions => ({ roomId: 'ae-room-1', name: '', durationMin: null, tri: defaultTri(), ...over });
const O = 'https://aedes.test';

describe('buildJoinUrl', () => {
  it('a plain room is the short join URL', () => {
    expect(buildJoinUrl(O, base())).toEqual({ ok: true, url: 'https://aedes.test/join/ae-room-1' });
  });

  it('writes only what was chosen, with the parameter names of the join page', () => {
    const built = buildJoinUrl(O, base({ name: 'Ada Lovelace', durationMin: 90, tri: { ...defaultTri(), audio: 'off', video: 'on', notify: 'off', noiseSuppression: 'on' } }));
    expect(built).toEqual({ ok: true, url: 'https://aedes.test/join/ae-room-1?audio=false&video=true&notify=false&noiseSuppression=true&name=Ada%20Lovelace&duration=01:30:00' });
  });

  it('reads back through parseJoinParams (round trip), for every preset and every option', () => {
    for (const minutes of DURATION_PRESETS_MIN) {
      const built = buildJoinUrl(O, base({ durationMin: minutes, name: 'Zoë & co', tri: { audio: 'on', video: 'off', screen: 'on', chat: 'off', hide: 'on', notify: 'off', noiseSuppression: 'on' } }));
      if (!built.ok) throw new Error('not built');
      const url = new URL(built.url);
      const parsed = parseJoinParams('ae-room-1', url.search);
      expect(parsed).toEqual({
        ok: true,
        params: {
          roomId: 'ae-room-1',
          audio: true, video: false, screen: true, chat: false, hide: true, notify: false, noiseSuppression: true,
          name: 'Zoë & co',
          ...(minutes === null ? {} : { durationSec: minutes * 60 }),
        },
      });
    }
  });

  it('refuses an invalid room id and a duration out of range (no URL is made)', () => {
    expect(buildJoinUrl(O, base({ roomId: 'a/b' }))).toEqual({ ok: false, error: 'room' });
    expect(buildJoinUrl(O, base({ roomId: 'login' }))).toEqual({ ok: false, error: 'room' });
    expect(buildJoinUrl(O, base({ roomId: '' }))).toEqual({ ok: false, error: 'room' });
    expect(buildJoinUrl(O, base({ durationMin: 0 }))).toEqual({ ok: false, error: 'duration' });
    expect(buildJoinUrl(O, base({ durationMin: DURATION_MAX_MIN + 1 }))).toEqual({ ok: false, error: 'duration' });
    expect(buildJoinUrl(O, base({ durationMin: 1.5 }))).toEqual({ ok: false, error: 'duration' });
  });

  it('the longest duration still fits the protocol bound', () => {
    expect(DURATION_MAX_MIN * 60).toBeLessThanOrEqual(DURATION_MAX_SEC);
    const built = buildJoinUrl(O, base({ durationMin: DURATION_MAX_MIN }));
    if (!built.ok) throw new Error('not built');
    expect(parseJoinParams('ae-room-1', new URL(built.url).search)).toMatchObject({ ok: true, params: { durationSec: DURATION_MAX_MIN * 60 } });
  });

  it('escapes the display name: no parameter or fragment can be smuggled through it', () => {
    const built = buildJoinUrl(O, base({ name: 'x&token=evil#clavis=1' }));
    if (!built.ok) throw new Error('not built');
    const url = new URL(built.url);
    expect(url.searchParams.get('token')).toBeNull();
    expect(url.hash).toBe('');
    expect(url.searchParams.get('name')).toBe('x&token=evil#clavis=1');
  });

  it('a name that is only control characters is left out', () => {
    expect(buildJoinUrl(O, base({ name: '\x00\x07 ' }))).toEqual({ ok: true, url: 'https://aedes.test/join/ae-room-1' });
  });

  it('appends the fragment last, after the query', () => {
    const key = generateClavis();
    const built = buildJoinUrl(O, base({ durationMin: 15 }), clavisFragment(key));
    if (!built.ok) throw new Error('not built');
    expect(built.url).toBe(`https://aedes.test/join/ae-room-1?duration=00:15:00#clavis=${key}`);
    expect(new URL(built.url).search).not.toContain(key);
  });
});

describe('helpers', () => {
  it('formatDurationParam', () => {
    expect(formatDurationParam(1)).toBe('00:01:00');
    expect(formatDurationParam(120)).toBe('02:00:00');
    expect(formatDurationParam(DURATION_MAX_MIN)).toBe('99:59:00');
  });
  it('parseCustomMinutes accepts whole minutes in range only', () => {
    expect(parseCustomMinutes(' 45 ')).toBe(45);
    for (const bad of ['', '0', '-5', '1.5', 'ten', '6000', '1e3', '123456']) expect(parseCustomMinutes(bad)).toBeNull();
  });
  it('the fragment name is the one the key reader looks for', () => {
    expect(clavisFragment('abc')).toBe(`#${CLAVIS_FRAGMENT_KEY}=abc`);
  });
});
