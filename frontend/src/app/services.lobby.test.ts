import { afterEach, describe, expect, it, vi } from 'vitest';

import { inertLobbyService, lobby, setLobbyService, type LobbyService } from './services';

afterEach(() => {
  setLobbyService(null);
});

describe('the lobby facade (P5-T12)', () => {
  it('is inert until the room runtime registers the real one: every command answers "disconnected", none throws', async () => {
    for (const run of [() => lobby.accept('a'), () => lobby.reject('a'), () => lobby.acceptAll(), () => lobby.rejectAll(), () => lobby.setEnabled(true)]) {
      await expect(run()).resolves.toEqual({ ok: false, code: 'client.disconnected' });
    }
  });

  it('delegates to the registered service, returns the previous one, and null restores the inert one', async () => {
    const accept = vi.fn<LobbyService['accept']>(() => Promise.resolve({ ok: true, changed: true }));
    const setEnabled = vi.fn<LobbyService['setEnabled']>(() => Promise.resolve({ ok: true }));
    const mine: LobbyService = {
      accept,
      reject: vi.fn(() => Promise.resolve({ ok: true as const })),
      acceptAll: vi.fn(() => Promise.resolve({ ok: true as const, count: 2 })),
      rejectAll: vi.fn(() => Promise.resolve({ ok: true as const, count: 1 })),
      setEnabled,
    };
    expect(setLobbyService(mine)).toBe(inertLobbyService);
    await expect(lobby.accept('p1')).resolves.toEqual({ ok: true, changed: true });
    await expect(lobby.acceptAll()).resolves.toEqual({ ok: true, count: 2 });
    await lobby.setEnabled(false);
    expect(accept).toHaveBeenCalledWith('p1');
    expect(setEnabled).toHaveBeenCalledWith(false);
    expect(setLobbyService(null)).toBe(mine);
    await expect(lobby.reject('p1')).resolves.toEqual({ ok: false, code: 'client.disconnected' });
  });
});
