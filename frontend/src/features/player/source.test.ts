import { describe, expect, it } from 'vitest';

import { resolvePlayerSource } from './source';

const ID = 'dQw4w9WgXcQ';

describe('resolvePlayerSource: YouTube', () => {
  it.each([
    [`https://www.youtube.com/watch?v=${ID}`],
    [`https://youtube.com/watch?v=${ID}&list=PL1`],
    [`https://m.youtube.com/watch?v=${ID}`],
    [`https://music.youtube.com/watch?v=${ID}`],
    [`https://youtu.be/${ID}`],
    [`https://www.youtube.com/embed/${ID}`],
    [`https://www.youtube.com/shorts/${ID}`],
    [`https://www.youtube.com/live/${ID}`],
    [`https://www.youtube-nocookie.com/embed/${ID}`],
  ])('embeds %s on youtube-nocookie.com with the id extracted', (url) => {
    const source = resolvePlayerSource(url);
    expect(source).toMatchObject({ kind: 'youtube', id: ID });
    expect(source.kind === 'youtube' && source.embedUrl).toBe(`https://www.youtube-nocookie.com/embed/${ID}?rel=0&playsinline=1`);
  });

  it('rebuilds the embed address from the id: nothing else of the peer URL reaches it', () => {
    const source = resolvePlayerSource(`https://www.youtube.com/watch?v=${ID}&x=%22%3E%3Cscript%3E&redirect=https://evil.test#frag`);
    expect(source.kind === 'youtube' && source.embedUrl).toBe(`https://www.youtube-nocookie.com/embed/${ID}?rel=0&playsinline=1`);
  });

  it.each([
    ['v=short', 'https://www.youtube.com/watch?v=short'],
    ['id with a quote', 'https://www.youtube.com/watch?v=abc%22onload%3Dx12'],
    ['id too long', `https://www.youtube.com/watch?v=${ID}extra`],
    ['no id', 'https://www.youtube.com/watch'],
    ['a channel page', 'https://www.youtube.com/@someone'],
    ['id with a path traversal', `https://www.youtube.com/embed/..%2F..%2Fx`],
  ])('does not embed a YouTube link whose id fails validation (%s)', (_name, url) => {
    expect(resolvePlayerSource(url)).toEqual({ kind: 'unsupported' });
  });

  it('does not treat a look-alike host as YouTube', () => {
    for (const url of [`https://youtube.com.evil.test/watch?v=${ID}`, `https://evilyoutube.com/watch?v=${ID}`, `https://youtu.be.evil.test/${ID}`]) {
      expect(resolvePlayerSource(url).kind).not.toBe('youtube');
    }
  });

  it('keeps a start offset only when it is a plain number or an h/m/s expression within a day', () => {
    const start = (q: string): number | null => {
      const s = resolvePlayerSource(`https://youtu.be/${ID}?${q}`);
      return s.kind === 'youtube' ? s.startSeconds : -1;
    };
    expect(start('t=90')).toBe(90);
    expect(start('t=90s')).toBe(90);
    expect(start('t=1m30s')).toBe(90);
    expect(start('start=1h2m3s')).toBe(3723);
    expect(start('t=abc')).toBeNull();
    expect(start('t=-5')).toBeNull();
    expect(start('t=999999')).toBeNull();
    expect(start('t=0')).toBeNull();
    const withStart = resolvePlayerSource(`https://youtu.be/${ID}?t=1m30s`);
    expect(withStart.kind === 'youtube' && withStart.embedUrl).toContain('start=90');
  });
});

describe('resolvePlayerSource: Vimeo', () => {
  it('extracts the id (and an unlisted-video hash) and rebuilds both addresses', () => {
    expect(resolvePlayerSource('https://vimeo.com/76979871')).toEqual({
      kind: 'vimeo',
      id: '76979871',
      hash: null,
      embedUrl: 'https://player.vimeo.com/video/76979871',
      pageUrl: 'https://vimeo.com/76979871',
    });
    expect(resolvePlayerSource('https://vimeo.com/76979871/abcdef1234')).toMatchObject({ hash: 'abcdef1234', pageUrl: 'https://vimeo.com/76979871/abcdef1234' });
    expect(resolvePlayerSource('https://player.vimeo.com/video/76979871?h=abcdef1234&autoplay=1')).toMatchObject({
      hash: 'abcdef1234',
      embedUrl: 'https://player.vimeo.com/video/76979871?h=abcdef1234',
    });
  });

  it('refuses a Vimeo link with a bad id or hash instead of passing the string on', () => {
    expect(resolvePlayerSource('https://vimeo.com/channels/staffpicks')).toEqual({ kind: 'unsupported' });
    expect(resolvePlayerSource('https://vimeo.com/123abc')).toEqual({ kind: 'unsupported' });
    const source = resolvePlayerSource('https://vimeo.com/123/NOT-HEX!');
    expect(source).toMatchObject({ kind: 'vimeo', hash: null });
  });
});

describe('resolvePlayerSource: direct media and policy', () => {
  it.each([
    ['https://cdn.example.org/a/clip.mp4', 'video'],
    ['https://cdn.example.org/clip.WEBM', 'video'],
    ['https://cdn.example.org/clip.ogg', 'video'],
    ['https://cdn.example.org/song.mp3', 'audio'],
    ['https://cdn.example.org/song.MP3?token=1', 'audio'],
    ['https://cdn.example.org/song.oga', 'audio'],
    ['https://cdn.example.org/stream', 'video'],
  ] as const)('%s is %s', (url, kind) => {
    expect(resolvePlayerSource(url)).toMatchObject({ kind, host: 'cdn.example.org' });
  });

  it.each([
    ['http, not https', 'http://cdn.example.org/clip.mp4'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:video/mp4;base64,AAAA'],
    ['localhost', 'https://localhost/clip.mp4'],
    ['loopback', 'https://127.0.0.1/clip.mp4'],
    ['private range', 'https://192.168.1.10/clip.mp4'],
    ['IPv6 loopback', 'https://[::1]/clip.mp4'],
    ['numeric shorthand', 'https://2130706433/clip.mp4'],
    ['credentials', 'https://user:pw@cdn.example.org/clip.mp4'],
    ['empty', ''],
    ['too long', `https://cdn.example.org/${'a'.repeat(2100)}.mp4`],
    ['non ascii', 'https://cdn.example.org/clipé.mp4'],
    ['a link that carries the room key', `https://cdn.example.org/clip.mp4#clavis=${'a'.repeat(43)}`],
  ])('refuses %s', (_name, url) => {
    expect(resolvePlayerSource(url)).toEqual({ kind: 'unsupported' });
  });
});
