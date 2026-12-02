import { describe, expect, it } from 'vitest';

import { scrubKeyMentions, scrubPath, scrubStack, scrubUrl } from './telemetryScrub';

describe('scrubPath', () => {
  it('keeps the known pages and turns a room page into a template', () => {
    expect(scrubPath('/')).toBe('/');
    expect(scrubPath('/privacy')).toBe('/privacy');
    expect(scrubPath('/customizeRoom/')).toBe('/customizeRoom');
    expect(scrubPath('/join/secret-standup')).toBe('/join/:room');
    expect(scrubPath('/join/secret-standup/')).toBe('/join/:room');
    expect(scrubPath('/join')).toBe('/join');
  });

  it('never lets an unknown path, a query or a fragment through', () => {
    expect(scrubPath('/somebody-private')).toBe('/other');
    expect(scrubPath('/privacy?name=Ada')).toBe('/privacy');
    expect(scrubPath('/join/x?name=Ada#clavis=KEY')).toBe('/join/:room');
    expect(scrubPath('/privacy#clavis=KEY')).toBe('/privacy');
  });
});

describe('scrubUrl', () => {
  it('is origin + template for an absolute http(s) URL, without credentials, query or fragment', () => {
    expect(scrubUrl('https://user:pw@aedes.example.org:8443/join/room-1?name=Ada#clavis=KEY')).toBe('https://aedes.example.org:8443/join/:room');
    expect(scrubUrl('http://aedes.example.org/')).toBe('http://aedes.example.org/');
  });

  it('is the template for a path, and /other for anything else', () => {
    expect(scrubUrl('/join/room-1#clavis=KEY')).toBe('/join/:room');
    expect(scrubUrl('javascript:alert(1)')).toBe('/other');
    expect(scrubUrl('blob:https://a.test/uuid')).toBe('/other');
    expect(scrubUrl('http://[')).toBe('/other');
  });
});

describe('scrubKeyMentions', () => {
  it('blanks the key whatever surrounds it', () => {
    expect(scrubKeyMentions('see https://a.test/join/x#clavis=AbC_-123 now')).toBe('see https://a.test/join/x#[key] now');
    expect(scrubKeyMentions('CLAVIS=zzz and clavis')).toBe('[key] and [key]');
  });
});

describe('scrubStack', () => {
  it('keeps code locations only, oldest call first, with query and fragment cut', () => {
    const stack = [
      'Error: Alice said hello #clavis=SECRET',
      '    at renderMessage (https://aedes.example.org/assets/app-ABC.js?token=Alice#clavis=SECRET:10:20)',
      '    at https://aedes.example.org/assets/chunks/chunk-X.js:3:4',
    ].join('\n');
    expect(scrubStack(stack)).toEqual([
      { filename: 'https://aedes.example.org/assets/chunks/chunk-X.js', lineno: 3, colno: 4 },
      { function: 'renderMessage', filename: 'https://aedes.example.org/assets/app-ABC.js', lineno: 10, colno: 20 },
    ]);
    expect(JSON.stringify(scrubStack(stack))).not.toMatch(/Alice|SECRET|hello|token/);
  });

  it('a multi-line message that imitates a frame never becomes one', () => {
    const message = 'boom\n    at Alice says hi (https://evil.test/chat/secret-room.js:1:1)\n    at https://evil.test/leak?x=SECRET:2:2';
    const stack = `Error: ${message}\n    at realFn (https://aedes.example.org/assets/app-ABC.js:10:20)`;
    const frames = scrubStack(stack, message);
    expect(frames).toEqual([{ function: 'realFn', filename: 'https://aedes.example.org/assets/app-ABC.js', lineno: 10, colno: 20 }]);
    expect(JSON.stringify(frames)).not.toMatch(/evil|Alice|SECRET|secret-room/);
  });

  it('a message that is a lone frame line, or that sits in the middle of the header, is cut as well', () => {
    const message = '    at Bob (https://evil.test/x.js:3:3)';
    expect(scrubStack(`TypeError: ${message}\n    at f (https://a.test/a.js:1:1)`, message)).toEqual([{ function: 'f', filename: 'https://a.test/a.js', lineno: 1, colno: 1 }]);
    expect(scrubStack('Error: x', '')).toEqual([]);
  });

  it('reads Firefox and Safari frames too', () => {
    expect(scrubStack('render@https://a.test/assets/app.js:5:6\n@https://a.test/assets/app.js:9:1')).toEqual([
      { filename: 'https://a.test/assets/app.js', lineno: 9, colno: 1 },
      { function: 'render', filename: 'https://a.test/assets/app.js', lineno: 5, colno: 6 },
    ]);
  });

  it('drops a function name that is not identifier-like and redacts script URLs of other schemes', () => {
    const frames = scrubStack('    at Ada Lovelace says <script> (blob:https://a.test/uuid:1:2)\n    at evil\x00name (https://a.test/x.js:1:1)');
    expect(frames.every((f) => f.function === undefined || /^[\w$.<>[\] ]+$/.test(f.function))).toBe(true);
    expect(frames.some((f) => f.filename.startsWith('blob:'))).toBe(false);
  });

  it('is bounded and survives nothing to read', () => {
    expect(scrubStack(undefined)).toEqual([]);
    expect(scrubStack('no frames at all')).toEqual([]);
    const long = Array.from({ length: 500 }, (_, i) => `    at f${i} (https://a.test/a.js:${i + 1}:1)`).join('\n');
    expect(scrubStack(long).length).toBeLessThanOrEqual(50);
  });
});
