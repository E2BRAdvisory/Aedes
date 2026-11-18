import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isSafeImageSrc } from '../spatium/safeImage';
import { gravatarUrl, isPlausibleEmail, normalizeEmail, sha256Hex } from './gravatar';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('gravatar', () => {
  it('hashes the trimmed, lower-cased address with SHA-256 in the browser', async () => {
    expect(await sha256Hex('abc')).toBe(sha('abc'));
    const expected = `https://www.gravatar.com/avatar/${sha('person@example.com')}?s=128&d=identicon`;
    expect(await gravatarUrl('  Person@Example.COM ')).toBe(expected);
  });

  it('the address itself never appears in the result and the URL passes the server rule', async () => {
    const url = await gravatarUrl('someone@example.org');
    expect(url).not.toBeNull();
    expect(url).not.toContain('someone');
    expect(url).not.toContain('example.org');
    expect(isSafeImageSrc(url ?? '')).toBe(true);
  });

  it('rejects what does not look like an email', async () => {
    for (const bad of ['', 'nobody', 'a@b', '@example.com', 'a b@example.com', 'a@@example.com']) {
      expect(isPlausibleEmail(bad), bad).toBe(false);
      expect(await gravatarUrl(bad), bad).toBeNull();
    }
    expect(normalizeEmail(' A@B.C ')).toBe('a@b.c');
  });
});
