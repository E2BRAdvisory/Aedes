import { afterEach, describe, expect, it, vi } from 'vitest';

import { isSafeLoginUrl, moderation, openLoginPage, restartSession, setModerationService, setSessionRestart } from './services';

afterEach(() => {
  setModerationService(null);
  setSessionRestart(null);
});

describe('moderation services (P4-T17)', () => {
  it('answers "not available" for every command until a service is registered', async () => {
    const calls = [moderation.mute(), moderation.hide('p'), moderation.stopScreen(), moderation.kick('p'), moderation.ban('p'), moderation.ejectAll(), moderation.setRoomLock('x'), moderation.setJoinLock(true)];
    for (const outcome of await Promise.all(calls)) expect(outcome).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('delegates to the registered service and restores the inert one on null', async () => {
    const kick = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unused = () => Promise.resolve({ ok: true as const });
    setModerationService({ mute: unused, hide: unused, stopScreen: unused, ban: unused, ejectAll: unused, setRoomLock: unused, setJoinLock: unused, kick });
    await expect(moderation.kick('p', 'why')).resolves.toEqual({ ok: true });
    expect(kick).toHaveBeenCalledWith('p', 'why');
    setModerationService(null);
    await expect(moderation.kick('p')).resolves.toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('restartSession reports whether a restart is registered', () => {
    expect(restartSession()).toBe(false);
    const restart = vi.fn();
    setSessionRestart(restart);
    expect(restartSession()).toBe(true);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('openLoginPage only navigates to same-origin paths', () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ assign } as unknown as Location);
    expect(openLoginPage('https://evil.example/')).toBe(false);
    expect(openLoginPage(undefined)).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(openLoginPage('/login')).toBe(true);
    expect(assign).toHaveBeenCalledWith('/login');
    expect(isSafeLoginUrl('/a?b=c#d')).toBe(true);
  });
});
