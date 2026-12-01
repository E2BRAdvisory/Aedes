import { describe, expect, it } from 'vitest';

import { blockedMediaFeatures, isFramed } from './policy';

const docWith = (policy: unknown, key: 'permissionsPolicy' | 'featurePolicy' = 'permissionsPolicy'): Document => ({ [key]: policy }) as unknown as Document;

describe('blockedMediaFeatures', () => {
  it('lists the capture features the embedding page withholds', () => {
    const only = (allowed: string[]) => ({ allowsFeature: (f: string) => allowed.includes(f) });
    expect(blockedMediaFeatures(docWith(only(['camera', 'microphone'])))).toEqual([]);
    expect(blockedMediaFeatures(docWith(only(['microphone'])))).toEqual(['camera']);
    expect(blockedMediaFeatures(docWith(only(['camera'])))).toEqual(['microphone']);
    expect(blockedMediaFeatures(docWith(only([])))).toEqual(['camera', 'microphone']);
  });

  it('falls back to the older featurePolicy; with no policy API it cannot tell and says nothing', () => {
    expect(blockedMediaFeatures(docWith({ allowsFeature: () => false }, 'featurePolicy'))).toEqual(['camera', 'microphone']);
    expect(blockedMediaFeatures({} as Document)).toEqual([]);
    expect(blockedMediaFeatures(docWith({}))).toEqual([]);
  });

  it('a browser that does not know a feature name is not reported as blocked', () => {
    const policy = {
      allowsFeature: (f: string) => {
        if (f === 'microphone') throw new TypeError('unknown feature');
        return true;
      },
    };
    expect(blockedMediaFeatures(docWith(policy))).toEqual([]);
  });
});

describe('isFramed', () => {
  it('is true inside a frame, and when the browser hides the top window', () => {
    const top: Record<string, unknown> = {};
    top['self'] = top;
    top['top'] = top;
    expect(isFramed(top as unknown as Window)).toBe(false);
    expect(isFramed({ self: {}, top: {} } as unknown as Window)).toBe(true);
    const hostile = { self: {} } as unknown as Window;
    Object.defineProperty(hostile, 'top', {
      get() {
        throw new Error('cross-origin');
      },
    });
    expect(isFramed(hostile)).toBe(true);
  });
});
