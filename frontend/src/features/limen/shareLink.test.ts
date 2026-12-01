import { describe, expect, it, vi } from 'vitest';

import { buildMailto, canWebShare, copyToClipboard, openMailto, shareWithSystem } from './shareLink';

const data = { title: 'T', text: 'X', url: 'https://aedes.test/join/r#clavis=KEY' };

describe('buildMailto', () => {
  it('percent-encodes subject and body; the link (with its key) sits inside the encoded body only', () => {
    const url = buildMailto('Join: r & s', 'Hello\n\nhttps://aedes.test/join/r?a=1&b=2#clavis=KEY');
    expect(url.startsWith('mailto:?subject=')).toBe(true);
    expect(url).not.toMatch(/[ #]/);
    expect(url).toContain('Join%3A%20r%20%26%20s');
    expect(url).toContain('Hello%0D%0A%0D%0Ahttps%3A%2F%2Faedes.test%2Fjoin%2Fr%3Fa%3D1%26b%3D2%23clavis%3DKEY');
    // the only raw '&' separates the two fields
    expect(url.split('&')).toHaveLength(2);
  });
  it('cannot add a recipient or header through the text', () => {
    const url = buildMailto('x', 'a&cc=evil@x.test');
    expect(url.split('&')).toHaveLength(2);
    expect(url).not.toContain('cc=');
  });
});

describe('shareWithSystem', () => {
  it('unsupported without the API, or when canShare refuses', async () => {
    expect(canWebShare({})).toBe(false);
    expect(await shareWithSystem(data, {})).toBe('unsupported');
    const share = vi.fn(() => Promise.resolve());
    expect(await shareWithSystem(data, { share, canShare: () => false })).toBe('unsupported');
    expect(share).not.toHaveBeenCalled();
  });
  it('shared, cancelled (AbortError) and failed', async () => {
    const share = vi.fn(() => Promise.resolve());
    expect(canWebShare({ share })).toBe(true);
    expect(await shareWithSystem(data, { share })).toBe('shared');
    expect(share).toHaveBeenCalledWith(data);
    expect(await shareWithSystem(data, { share: () => Promise.reject(new DOMException('x', 'AbortError')) })).toBe('cancelled');
    expect(await shareWithSystem(data, { share: () => Promise.reject(new DOMException('x', 'NotAllowedError')) })).toBe('failed');
    expect(await shareWithSystem(data, { share: () => { throw new TypeError('sync'); } })).toBe('failed');
  });
});

describe('openMailto / copyToClipboard', () => {
  it('only a mailto: URL is handed to the browser', () => {
    const assign = vi.fn();
    openMailto('https://evil.test/', assign);
    openMailto('javascript:alert(1)', assign);
    expect(assign).not.toHaveBeenCalled();
    openMailto('mailto:?subject=x', assign);
    expect(assign).toHaveBeenCalledExactlyOnceWith('mailto:?subject=x');
  });
  it('copy reports false when the clipboard is missing or rejects', async () => {
    expect(await copyToClipboard('x', null)).toBe(false);
    expect(await copyToClipboard('x', {})).toBe(false);
    expect(await copyToClipboard('x', { writeText: () => Promise.reject(new Error('denied')) })).toBe(false);
    const writeText = vi.fn(() => Promise.resolve());
    expect(await copyToClipboard('x', { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('x');
  });
});
