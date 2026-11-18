import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncLocation } from './navigation';
import { AUTOJOIN_KEY } from './recentRoom';
import { getPrejoinJoin, getPrejoinMedia, redirectToLogin, setPrejoinJoin, setPrejoinMedia } from './services';

describe('prejoin services', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/join/demo');
    syncLocation();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('the default media is inert and no join is wired', async () => {
    const media = getPrejoinMedia();
    await expect(media.startCam()).resolves.toBeUndefined();
    const unsubscribe = media.onNotice(() => undefined);
    unsubscribe();
    expect(getPrejoinJoin()).toBeNull();
  });

  it('the implementations can be injected and restored', () => {
    const join = { submit: vi.fn() };
    const previous = setPrejoinJoin(join);
    expect(getPrejoinJoin()).toBe(join);
    setPrejoinJoin(previous);
    expect(getPrejoinJoin()).toBe(previous);
    const media = getPrejoinMedia();
    expect(setPrejoinMedia(null)).toBe(media);
  });

  it('login redirect: SPA page through the router, remembering only the room id', () => {
    expect(redirectToLogin('/login?next=%2Fjoin%2Fdemo', 'demo')).toBe(true);
    expect(window.location.pathname).toBe('/login');
    expect(window.sessionStorage.getItem(AUTOJOIN_KEY)).toBe('demo');
  });

  it('login redirect: a server page (OIDC start) is a full same-origin navigation', () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, pathname: '/join/demo', search: '', hash: '' });
    expect(redirectToLogin('/auth/login?room=demo', 'demo')).toBe(true);
    expect(assign).toHaveBeenCalledWith('/auth/login?room=demo');
    vi.unstubAllGlobals();
  });

  it.each(['//evil.example/login', 'https://evil.example/login', '/\\evil.example', 'javascript:alert(1)', ''])('refuses %s', (url) => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, pathname: '/join/demo', search: '', hash: '' });
    expect(redirectToLogin(url, 'demo')).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(AUTOJOIN_KEY)).toBeNull();
    vi.unstubAllGlobals();
  });
});
