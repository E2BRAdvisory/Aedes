import { afterEach, describe, expect, it, vi } from 'vitest';

import { effectsPolicy, isSnowSeason, NO_EFFECTS, readEffectsEnvironment, readSnow, resetSnow, SNOW_KEY, writeSnow } from './landingEffects';

const calm = { reducedMotion: false, mobile: false, lowPower: false, finePointer: true };

afterEach(() => {
  localStorage.clear();
  resetSnow();
  vi.restoreAllMocks();
});

describe('effectsPolicy', () => {
  it('a desktop with a mouse gets everything (snow still waits for the user and the season)', () => {
    expect(effectsPolicy(calm)).toEqual({ spotlight: true, cursorLight: true, snowAllowed: true });
  });

  it('a touch-only desktop has no cursor light', () => {
    expect(effectsPolicy({ ...calm, finePointer: false })).toEqual({ spotlight: true, cursorLight: false, snowAllowed: true });
  });

  it.each([['reduced motion', { reducedMotion: true }], ['mobile', { mobile: true }], ['low power', { lowPower: true }]])('%s turns every effect off', (_name, change) => {
    expect(effectsPolicy({ ...calm, ...change })).toBe(NO_EFFECTS);
  });
});

describe('readEffectsEnvironment', () => {
  const win = (nav: Record<string, unknown>, media: (q: string) => boolean): Window =>
    ({ navigator: nav, matchMedia: (q: string) => ({ matches: media(q), addEventListener: () => undefined, removeEventListener: () => undefined }) }) as unknown as Window;
  const fine = (q: string): boolean => q === '(pointer: fine)' || q === '(hover: hover)';

  it('reads a normal desktop as calm', () => {
    expect(readEffectsEnvironment(win({ userAgent: 'Mozilla/5.0 (Macintosh)', hardwareConcurrency: 8, deviceMemory: 8 }, fine))).toEqual(calm);
  });

  it('spots mobile by the client hint, the user agent or a coarse pointer', () => {
    expect(readEffectsEnvironment(win({ userAgentData: { mobile: true } }, fine)).mobile).toBe(true);
    expect(readEffectsEnvironment(win({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }, fine)).mobile).toBe(true);
    expect(readEffectsEnvironment(win({ userAgent: 'x' }, (q) => q === '(pointer: coarse)')).mobile).toBe(true);
  });

  it('spots a low-power device: data saver, 2 cores or fewer, 2 GB or less', () => {
    expect(readEffectsEnvironment(win({ connection: { saveData: true } }, fine)).lowPower).toBe(true);
    expect(readEffectsEnvironment(win({ hardwareConcurrency: 2 }, fine)).lowPower).toBe(true);
    expect(readEffectsEnvironment(win({ deviceMemory: 2 }, fine)).lowPower).toBe(true);
    expect(readEffectsEnvironment(win({ hardwareConcurrency: 4, deviceMemory: 4 }, fine)).lowPower).toBe(false);
  });

  it('missing APIs mean no sign of a problem', () => {
    expect(readEffectsEnvironment(win({}, () => false))).toEqual({ reducedMotion: false, mobile: false, lowPower: false, finePointer: false });
  });
});

describe('seasonal snow', () => {
  it('is offered in December and January only', () => {
    expect(isSnowSeason(new Date(2026, 11, 2))).toBe(true);
    expect(isSnowSeason(new Date(2027, 0, 20))).toBe(true);
    expect(isSnowSeason(new Date(2026, 6, 15))).toBe(false);
    expect(isSnowSeason(new Date(2027, 1, 1))).toBe(false);
  });

  it('is off until the user turns it on; the choice is remembered and can be undone', () => {
    expect(readSnow()).toBe(false);
    writeSnow(true);
    expect(localStorage.getItem(SNOW_KEY)).toBe('1');
    expect(readSnow()).toBe(true);
    writeSnow(false);
    expect(localStorage.getItem(SNOW_KEY)).toBeNull();
    expect(readSnow()).toBe(false);
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readSnow()).toBe(false);
    expect(() => {
      writeSnow(true);
    }).not.toThrow();
  });
});
