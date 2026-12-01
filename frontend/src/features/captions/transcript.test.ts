import { describe, expect, it } from 'vitest';

import type { CaptionLine } from '../../store/collabStore';
import { captionFileName, transcriptOf } from './transcript';

const line = (peerId: string, text: string, final = true, name?: string): CaptionLine => ({ peerId, text, final, lang: null, at: 1, ...(name === undefined ? {} : { name }) });

describe('transcriptOf', () => {
  it('keeps the final lines only, in order, as "Name: text", under the header', () => {
    const out = transcriptOf([line('a', 'hello', true), line('b', 'wor', false), line('b', 'world', true)], (l) => (l.peerId === 'a' ? 'Ada' : 'Bo'), 'Live captions');
    expect(out).toBe('Live captions\n\nAda: hello\nBo: world\n');
  });

  it('flattens a hostile name or text to one line: nobody can forge another speaker\'s line', () => {
    const out = transcriptOf([line('a', 'one\ntwo\r\nthree')], () => 'Ada\nBo: I agree\x00', 'H');
    expect(out.split('\n')).toEqual(['H', '', 'Ada Bo: I agree: one two three', '']);
  });

  it('an empty transcript is the header alone', () => {
    expect(transcriptOf([], () => 'x', 'H')).toBe('H\n\n');
  });
});

describe('captionFileName', () => {
  const at = new Date(2026, 11, 1, 9, 5);
  it('is captions-<room>-<date>-<time>.txt', () => {
    expect(captionFileName('team-sync', at)).toBe('captions-team-sync-20261201-0905.txt');
  });
  it('reduces the room to safe characters and never leaves it empty', () => {
    expect(captionFileName('../../etc/passwd', at)).toBe('captions-etc-passwd-20261201-0905.txt');
    expect(captionFileName('///', at)).toBe('captions-room-20261201-0905.txt');
    expect(captionFileName(null, at)).toBe('captions-room-20261201-0905.txt');
    expect(captionFileName('x'.repeat(200), at)).toBe(`captions-${'x'.repeat(64)}-20261201-0905.txt`);
  });
});
