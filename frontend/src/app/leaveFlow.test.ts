import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Features } from '../core/signaling/protocol.gen';
import { roomStore } from '../store/roomStore';
import { completeLeave, EXIT_WAIT_MAX_MS, isLeaving, leaveLinksOf, leaveTargetOf, safeLeaveUrl, setLeaveRedirectHook, type LeaveEnv } from './leaveFlow';

function seedFeatures(survey: Features['survey'], redirect: Features['redirect']): void {
  roomStore.setState({
    serverInfo: {
      features: { survey, redirect } as Features,
      limits: {} as never,
      server: {} as never,
      identity: {} as never,
    },
  });
}

interface Fake {
  env: LeaveEnv;
  finish(): void;
  where: { value: string };
  assign: ReturnType<typeof vi.fn>;
  openTab: ReturnType<typeof vi.fn>;
  fire(): void;
  cleared: unknown[];
}

function fake(): Fake {
  let finish: () => void = () => undefined;
  const exited = new Promise<void>((r) => {
    finish = r;
  });
  const where = { value: '/room-1' };
  const assign = vi.fn();
  const openTab = vi.fn();
  let timer: (() => void) | null = null;
  const cleared: unknown[] = [];
  return {
    env: {
      exited: () => exited,
      assign,
      openTab,
      location: () => where.value,
      setTimeout: (fn) => {
        timer = fn;
        return 'h';
      },
      clearTimeout: (h) => cleared.push(h),
    },
    finish,
    where,
    assign,
    openTab,
    fire: () => timer?.(),
    cleared,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  roomStore.getState().resetRoom();
  roomStore.setState({ serverInfo: null });
});
afterEach(() => {
  setLeaveRedirectHook(null);
});

describe('safeLeaveUrl', () => {
  it.each([
    ['https://example.test/survey?x=1', 'https://example.test/survey?x=1'],
    ['http://example.test', 'http://example.test/'],
  ])('accepts %s', (raw, href) => {
    expect(safeLeaveUrl(raw)).toBe(href);
  });
  it.each([
    'javascript:alert(1)',
    'data:text/html,x',
    'ftp://example.test',
    '//example.test/x',
    '/relative',
    'https://user:pw@example.test/',
    'https://example.test/a b',
    'https://example.test/\nx',
    '',
    'https://' + 'a'.repeat(2100) + '.test/',
  ])('refuses %j', (raw) => {
    expect(safeLeaveUrl(raw)).toBeNull();
  });
  it('refuses a value that is not a string', () => {
    expect(safeLeaveUrl(undefined)).toBeNull();
    expect(safeLeaveUrl(5)).toBeNull();
  });
});

describe('leaveLinksOf / leaveTargetOf', () => {
  it('needs active AND a safe URL', () => {
    expect(leaveLinksOf({ survey: { active: true, url: 'https://s.test/' }, redirect: { active: false, url: 'https://r.test/' } })).toEqual({ survey: 'https://s.test/', redirect: null });
    expect(leaveLinksOf({ survey: { active: true }, redirect: { active: true, url: 'javascript:1' } })).toEqual({ survey: null, redirect: null });
    expect(leaveLinksOf(null)).toEqual({ survey: null, redirect: null });
  });
  it('redirect wins the window; the survey becomes a tab when both are set', () => {
    expect(leaveTargetOf({ survey: 'https://s/', redirect: 'https://r/' })).toEqual({ kind: 'url', url: 'https://r/', isRedirect: true, surveyTab: 'https://s/' });
    expect(leaveTargetOf({ survey: 'https://s/', redirect: null })).toEqual({ kind: 'url', url: 'https://s/', isRedirect: false, surveyTab: null });
    expect(leaveTargetOf({ survey: null, redirect: null })).toEqual({ kind: 'landing' });
  });
});

describe('completeLeave', () => {
  it('goes to the landing page at once when nothing is configured', async () => {
    window.history.replaceState(null, '', '/room-1');
    const f = fake();
    await completeLeave(f.env);
    expect(window.location.pathname).toBe('/');
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('survey only: waits for the exit, then opens the survey in this window (nothing appended to the URL)', async () => {
    seedFeatures({ active: true, url: 'https://s.test/feedback' }, { active: false });
    const f = fake();
    const done = completeLeave(f.env);
    await Promise.resolve();
    expect(f.assign).not.toHaveBeenCalled(); // the exit is still running
    f.finish();
    await done;
    expect(f.assign).toHaveBeenCalledExactlyOnceWith('https://s.test/feedback');
    expect(f.openTab).not.toHaveBeenCalled();
    expect(f.cleared).toEqual(['h']);
  });

  it('redirect only: waits for the exit, then redirects', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    f.finish();
    await done;
    expect(f.assign).toHaveBeenCalledExactlyOnceWith('https://r.test/bye');
    expect(f.openTab).not.toHaveBeenCalled();
  });

  it('both: the survey opens in a tab at the click, before the exit is over; the window follows the redirect after it', async () => {
    seedFeatures({ active: true, url: 'https://s.test/f' }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    expect(f.openTab).toHaveBeenCalledExactlyOnceWith('https://s.test/f');
    expect(f.assign).not.toHaveBeenCalled();
    f.finish();
    await done;
    expect(f.assign).toHaveBeenCalledExactlyOnceWith('https://r.test/bye');
  });

  it('is "leaving" exactly while the exit is awaited before a survey / redirect; never for the landing page', async () => {
    window.history.replaceState(null, '', '/room-1');
    await completeLeave(fake().env);
    expect(isLeaving()).toBe(false);

    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    expect(isLeaving()).toBe(true);
    f.finish();
    await done;
    expect(isLeaving()).toBe(false);
  });

  it('"leaving" is cleared when the exit is cut by the cap or the user went elsewhere', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    f.where.value = '/elsewhere';
    f.fire();
    await done;
    expect(isLeaving()).toBe(false);
  });

  it('a second call while one runs is the same leave (dock button and onLeft both call it)', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const a = completeLeave(f.env);
    const b = completeLeave(f.env);
    expect(b).toBe(a);
    f.finish();
    await a;
    expect(f.assign).toHaveBeenCalledTimes(1);
  });

  it('a server that never finishes the exit does not hold the page: the cap fires', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    await Promise.resolve();
    expect(f.assign).not.toHaveBeenCalled();
    f.fire();
    await done;
    expect(f.assign).toHaveBeenCalledTimes(1);
    expect(EXIT_WAIT_MAX_MS).toBe(20_000);
  });

  it('a failing exit still ends in the redirect', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    f.env.exited = () => Promise.reject(new Error('boom'));
    await completeLeave(f.env);
    expect(f.assign).toHaveBeenCalledTimes(1);
  });

  it('drops the redirect when the user went somewhere else meanwhile', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    const f = fake();
    const done = completeLeave(f.env);
    f.where.value = '/another-room';
    f.finish();
    await done;
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('an embed hook that takes the redirect keeps this window (landing page), a hook that refuses falls back to the window', async () => {
    seedFeatures({ active: false }, { active: true, url: 'https://r.test/bye' });
    window.history.replaceState(null, '', '/room-1');
    const hook = vi.fn(() => true);
    setLeaveRedirectHook(hook);
    const f = fake();
    const done = completeLeave(f.env);
    f.finish();
    await done;
    expect(hook).toHaveBeenCalledExactlyOnceWith('https://r.test/bye');
    expect(f.assign).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');

    setLeaveRedirectHook(() => false);
    const g = fake();
    const again = completeLeave(g.env);
    g.finish();
    await again;
    expect(g.assign).toHaveBeenCalledExactlyOnceWith('https://r.test/bye');
  });

  it('a survey is never handed to the embed hook', async () => {
    seedFeatures({ active: true, url: 'https://s.test/f' }, { active: false });
    const hook = vi.fn(() => true);
    setLeaveRedirectHook(hook);
    const f = fake();
    const done = completeLeave(f.env);
    f.finish();
    await done;
    expect(hook).not.toHaveBeenCalled();
    expect(f.assign).toHaveBeenCalledWith('https://s.test/f');
  });

  it('an active link with an unsafe URL counts as none: landing page, no navigation to it', async () => {
    seedFeatures({ active: true, url: 'javascript:alert(1)' }, { active: true, url: 'https://user:pw@r.test/' });
    window.history.replaceState(null, '', '/room-1');
    const f = fake();
    await completeLeave(f.env);
    expect(f.assign).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
  });
});
