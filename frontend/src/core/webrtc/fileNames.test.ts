import { describe, expect, it } from 'vitest';
import { FALLBACK_NAME, SAFE_NAME_MAX_BYTES, extensionOf, isExecutableName, sanitizeFileName, sanitizeMime } from './fileNames';

describe('sanitizeFileName', () => {
  it.each([
    ['report.pdf', 'report.pdf'],
    ['.bashrc', 'bashrc'],
    ['...hidden.txt', 'hidden.txt'],
    ['name.', 'name'],
    ['  spaced  ', 'spaced'],
    ['a/b\\c.txt', 'a_b_c.txt'],
    ['a:b*c?.txt', 'a_b_c_.txt'],
    ['', FALLBACK_NAME],
    ['...', FALLBACK_NAME],
    ['CON', '_CON'],
    ['con.txt', '_con.txt'],
    ['LPT1.log', '_LPT1.log'],
    ['COM9', '_COM9'],
    ['con.tar.gz', '_con.tar.gz'],
    ['NUL.a.b', '_NUL.a.b'],
    ['COM1.txt.exe', '_COM1.txt.exe'],
    ['Aux .txt', '_Aux.txt'],
    ['lpt3.', '_lpt3'],
    ['contact.tar.gz', 'contact.tar.gz'],
    ['x.con.txt', 'x.con.txt'],
    ['console.txt', 'console.txt'],
    ['evil‮txt.exe', 'eviltxt.exe'],
    ['zero​width.txt', 'zerowidth.txt'],
    ['ctl\u0007.txt', 'ctl.txt'],
  ])('%j -> %j', (input, expected) => {
    expect(sanitizeFileName(input)).toBe(expected);
  });

  it('keeps the extension and the byte budget on a long name, multi-byte included', () => {
    const long = `${'é'.repeat(300)}.tar`;
    const out = sanitizeFileName(long);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(SAFE_NAME_MAX_BYTES);
    expect(out.endsWith('.tar')).toBe(true);
    expect(sanitizeFileName('x'.repeat(500)).length).toBeLessThanOrEqual(SAFE_NAME_MAX_BYTES);
  });

  it('is idempotent and never yields a separator, a leading dot or an empty name', () => {
    for (const raw of ['../../etc/passwd', '.', '..', 'a\\..\\b', '\u0000', 'NUL.', ' .hidden', 'x'.repeat(400)]) {
      const once = sanitizeFileName(raw);
      expect(sanitizeFileName(once)).toBe(once);
      expect(once).not.toMatch(/[\\/:*?"<>|]/);
      expect(once.startsWith('.')).toBe(false);
      expect(once).not.toBe('');
    }
  });
});

describe('executable and MIME handling', () => {
  it('flags the last extension case-insensitively', () => {
    expect(extensionOf('a.PDF.Exe')).toBe('exe');
    expect(extensionOf('noext')).toBe('');
    expect(extensionOf('trailing.')).toBe('');
    for (const n of ['setup.EXE', 'x.pdf.scr', 'run.sh', 'page.html', 'logo.svg', 'a.jar']) expect(isExecutableName(n), n).toBe(true);
    for (const n of ['photo.png', 'notes.txt', 'exe', 'archive.zip']) expect(isExecutableName(n), n).toBe(false);
  });

  it('keeps only a printable ASCII MIME type of bounded length', () => {
    expect(sanitizeMime('image/png')).toBe('image/png');
    expect(sanitizeMime('text/ht\nml')).toBe('');
    expect(sanitizeMime('é/x')).toBe('');
    expect(sanitizeMime('a'.repeat(128))).toBe('');
  });
});
