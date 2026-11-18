import { describe, expect, it } from 'vitest';
import { COMBINING_RUN_MAX, normalizeFileName, normalizeText, type NormalizeOptions } from './normalize';

// The accept table mirrors TestNormalizeText / TestNormalizeTextRejects of backend/internal/protocol/validate_test.go.
const nfc = 'é';
const nfd = 'é';
const run = (n: number, m = '́'): string => m.repeat(n);
const accept: [string, string, NormalizeOptions, string][] = [
  ['plain', 'Hello', { max: 10 }, 'Hello'],
  ['nfd composed to nfc', nfd, { max: 10 }, nfc],
  ['nfc unchanged', nfc, { max: 10 }, nfc],
  ['hangul jamo composed', '한', { max: 10 }, '한'],
  ['RTL override removed', 'ab‮cd', { max: 10 }, 'abcd'],
  ['all bidi controls removed', 'a‎‏‪‫‬‭‮⁦⁧⁨⁩b', { max: 10 }, 'ab'],
  ['Arabic letter mark removed', 'a؜b', { max: 10 }, 'ab'],
  ['combining run of exactly the maximum', 'x' + run(COMBINING_RUN_MAX), { max: 40 }, 'x' + run(COMBINING_RUN_MAX)],
  ['precomposed base at the boundary', 'é' + run(COMBINING_RUN_MAX - 1), { max: 100 }, 'é' + run(COMBINING_RUN_MAX - 1)],
  ['two-non-starter base at the boundary', 'ṩ' + run(COMBINING_RUN_MAX - 2), { max: 100 }, 'ṩ' + run(COMBINING_RUN_MAX - 2)],
  ['several runs each at the maximum', ('x' + run(COMBINING_RUN_MAX)).repeat(3), { max: 200 }, ('x' + run(COMBINING_RUN_MAX)).repeat(3)],
  ['a grapheme joiner in the input is preserved', 'a͏b', { max: 10 }, 'a͏b'],
  ['zero width removed', 'a​b‌c‍d⁠e﻿f', { max: 10 }, 'abcdef'],
  ['line and paragraph separators removed', 'a b c', { max: 10 }, 'abc'],
  ['C0 removed', 'a\x00b\x01c\x1fd', { max: 10 }, 'abcd'],
  ['DEL and C1 removed', 'a\x7fb\u0080c\u009fd', { max: 10 }, 'abcd'],
  ['NEL removed', 'a\u0085b', { max: 10 }, 'ab'],
  ['newline removed on single line', 'a\nb\tc', { max: 10 }, 'abc'],
  ['newline and tab kept on multi-line', 'a\nb\tc', { max: 10, multiline: true }, 'a\nb\tc'],
  ['CR removed on multi-line', 'a\r\nb', { max: 10, multiline: true }, 'a\nb'],
  ['other C0 removed on multi-line', 'a\x0bb\x0cc', { max: 10, multiline: true }, 'abc'],
  ['trim', '  \t hi \n ', { max: 10, multiline: true }, 'hi'],
  ['trim unicode space', ' 　hi ', { max: 10 }, 'hi'],
  ['inner space kept', 'a  b', { max: 10 }, 'a  b'],
  ['empty allowed', '', { max: 10 }, ''],
  ['only stripped chars', '​‮\x00', { max: 10 }, ''],
  ['limit counts code points not bytes', '\u{1F600}'.repeat(64), { max: 64 }, '\u{1F600}'.repeat(64)],
  ['limit counts after nfc', nfd.repeat(64), { max: 64 }, nfc.repeat(64)],
  ['limit counts after stripping', 'a​'.repeat(64), { max: 64 }, 'a'.repeat(64)],
  ['limit exact', 'abcde', { max: 5 }, 'abcde'],
  ['min exact', 'ab', { min: 2, max: 5 }, 'ab'],
  ['strip creates a composition', 'a​́', { max: 5 }, 'á'],
  ['max beyond ceiling is clamped', 'abc', { max: Number.MAX_SAFE_INTEGER }, 'abc'],
  ['max unset uses ceiling', 'a'.repeat(5000), {}, 'a'.repeat(5000)],
  ['2500 x e-acute accepted at 4000', nfc.repeat(2500), { max: 4000, multiline: true }, nfc.repeat(2500)],
  ['at the limit before normalisation, under after', nfd.repeat(10), { max: 10 }, nfc.repeat(10)],
];
const reject: [string, string, NormalizeOptions][] = [
  ['over limit is rejected not truncated', 'abcdef', { max: 5 }],
  ['over limit by one emoji', '\u{1F600}'.repeat(65), { max: 64 }],
  ['under minimum', '', { min: 1, max: 5 }],
  ['only stripped chars under minimum', '​​', { min: 1, max: 5 }],
  ['only spaces under minimum', '   ', { min: 1, max: 5 }],
  ['combining run one over the maximum', 'x' + run(COMBINING_RUN_MAX + 1), { max: 100 }],
  ['long combining run', 'x' + run(500), { max: 600 }],
  ['marks of mixed categories', 'x' + '́ः⃝'.repeat(11), { max: 100 }],
  ['marks that decompose into more non-starters', '̈́'.repeat(16), { max: 100 }],
  ['marks separated by a removed character', 'x' + run(20) + '​' + run(20), { max: 100 }],
  ['precomposed base (2 non-starters) then 29 marks', 'ṩ' + run(29), { max: 100 }],
  ['precomposed base (1 non-starter) then 30 marks', 'é' + run(30), { max: 100 }],
  ['lone high surrogate', 'ab\ud800cd', { max: 10 }],
  ['lone low surrogate', 'ab\udc00cd', { max: 10 }],
  ['huge string', 'a'.repeat(10 << 20), { max: 64 }],
  ['huge string of zero width', '​'.repeat(3 << 20), { max: 64 }],
  ['over ceiling even when a larger max is requested', 'a'.repeat(100_001), { max: Number.MAX_SAFE_INTEGER }],
  ['just over limit after trim', ' aaaaaa ', { max: 5 }],
  ['4001 e-acute over the chat limit', nfc.repeat(4001), { max: 4000, multiline: true }],
];

describe('normalizeText (parity with NormalizeText)', () => {
  it.each(accept)('accepts: %s', (_n, input, opts, want) => {
    expect(normalizeText(input, opts)).toBe(want);
  });
  it.each(reject)('rejects: %s', (_n, input, opts) => {
    expect(normalizeText(input, opts)).toBeNull();
  });
  it('is idempotent on the accepted table', () => {
    for (const [, , opts, want] of accept) expect(normalizeText(want, opts)).toBe(want);
  });
  it('NFC-equivalent inputs compare equal', () => {
    expect(normalizeText(nfc + 'x', { max: 5 })).toBe(normalizeText(nfd + 'x', { max: 5 }));
  });
});

describe('normalizeFileName (parity with validFileName)', () => {
  it('normalises bidi and zero width after the control check', () => {
    expect(normalizeFileName('invoice‮txt.exe')).toBe('invoicetxt.exe');
    expect(normalizeFileName('a​b.txt')).toBe('ab.txt');
    expect(normalizeFileName('é.txt')).toBe('é.txt');
  });
  it.each([['C1', 'a\u0085b'], ['DEL', 'a\x7fb'], ['NUL', 'a\x00b'], ['newline', 'a\nb'], ['tab', 'a\tb'], ['slash', 'a/b'], ['backslash', 'a\\b'], ['colon', 'a:b'], ['quote', 'a"b'], ['star', 'a*b'], ['lt', 'a<b'], ['pipe', 'a|b'], ['empty', ''], ['only spaces', '   '], ['only zero width', '​'], ['lone surrogate', 'a\ud800'], ['256 chars', 'a'.repeat(256)]])('rejects %s', (_n, name) => {
    expect(normalizeFileName(name)).toBeNull();
  });
  it('accepts 255 code points and trims', () => {
    expect(normalizeFileName('a'.repeat(255))).toBe('a'.repeat(255));
    expect(normalizeFileName('  a.txt ')).toBe('a.txt');
  });
});
