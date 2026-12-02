/**
 * Landing page visual effects (spotlight, cursor light, seasonal snow): which of them may run, and the one preference the user has (snow).
 *
 * Everything here is decoration. The rules that keep it harmless:
 *  - none of it runs when the user asked for reduced motion, on a touch/mobile device or on a device that looks low on power
 *    (data saver on, 2 cores or fewer, 2 GB of memory or less): the page is then exactly the plain page;
 *  - snow is OFF until the user turns it on, and the switch is only offered in the season (December and January);
 *  - nothing is sent anywhere and nothing but the snow switch (`aedes:landing:snow`) is stored.
 */
import { useSyncExternalStore } from 'react';

import { prefersReducedMotion, usePrefersReducedMotion } from '../ui/usePrefersReducedMotion';

export interface EffectsEnvironment {
  reducedMotion: boolean;
  /** Touch or mobile device: no cursor, small screen, battery. */
  mobile: boolean;
  /** Data saver on, few cores or little memory. */
  lowPower: boolean;
  /** A mouse or trackpad is the primary pointer. */
  finePointer: boolean;
}

export interface EffectsPolicy {
  spotlight: boolean;
  cursorLight: boolean;
  /** Snow may be offered (it still waits for the user's switch and for the season). */
  snowAllowed: boolean;
}

export const NO_EFFECTS: EffectsPolicy = Object.freeze({ spotlight: false, cursorLight: false, snowAllowed: false });

export function effectsPolicy(env: EffectsEnvironment): EffectsPolicy {
  if (env.reducedMotion || env.mobile || env.lowPower) return NO_EFFECTS;
  return { spotlight: true, cursorLight: env.finePointer, snowAllowed: true };
}

interface NavigatorHints {
  userAgent?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  connection?: { saveData?: boolean };
  userAgentData?: { mobile?: boolean };
}

/** Reads the environment once; every probe is optional (a missing API means "no sign of a problem"). */
export function readEffectsEnvironment(win: Window = window): EffectsEnvironment {
  const nav = win.navigator as unknown as NavigatorHints;
  const match = (q: string): boolean => typeof win.matchMedia === 'function' && win.matchMedia(q).matches;
  const finePointer = match('(pointer: fine)') && match('(hover: hover)');
  const mobile = nav.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent ?? '') || match('(pointer: coarse)');
  const lowPower =
    nav.connection?.saveData === true ||
    (typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0 && nav.hardwareConcurrency <= 2) ||
    (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 2);
  return { reducedMotion: prefersReducedMotion(), mobile, lowPower, finePointer };
}

/** The effects the page may run now. Follows a change of the reduced-motion setting while the page is open. */
export function useEffectsPolicy(): EffectsPolicy {
  const reduced = usePrefersReducedMotion();
  const env = useSyncExternalStore(
    () => () => undefined,
    () => stableEnvironment(),
    () => stableEnvironment(),
  );
  return effectsPolicy({ ...env, reducedMotion: reduced });
}

let cachedEnvironment: EffectsEnvironment | null = null;
function stableEnvironment(): EffectsEnvironment {
  cachedEnvironment ??= readEffectsEnvironment();
  return cachedEnvironment;
}
/** For tests: forget the environment read so far. */
export function resetEffectsEnvironment(): void {
  cachedEnvironment = null;
}

/** December and January: the months of the Northern-hemisphere winter holidays. */
export function isSnowSeason(now: Date = new Date()): boolean {
  const month = now.getMonth();
  return month === 11 || month === 0;
}

// ------------------------------------------------------------------------------------------------------ the snow switch

export const SNOW_KEY = 'aedes:landing:snow';

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readSnow(): boolean {
  try {
    return storage()?.getItem(SNOW_KEY) === '1';
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();

export function writeSnow(on: boolean): void {
  try {
    const s = storage();
    if (on) s?.setItem(SNOW_KEY, '1');
    else s?.removeItem(SNOW_KEY);
  } catch {
    /* storage denied: the switch then lasts until the page is left (kept in `memory`) */
  }
  memory = on;
  for (const l of [...listeners]) l();
}

let memory: boolean | null = null;
function snapshot(): boolean {
  return memory ?? readSnow();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The user's snow switch (off by default). */
export function useSnow(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

/** For tests. */
export function resetSnow(): void {
  memory = null;
  listeners.clear();
}
