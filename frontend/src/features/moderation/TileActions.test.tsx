import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TileMenu } from '../spatium/TileMenu';
import { tileIdOf, type TileDescriptor } from '../spatium/layout';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { ModerationDialogs } from './ModerationDialogs';
import { ParticipantActions, useTileMenuItems } from './TileActions';
import { resetI18n } from '../../i18n';
import { installErrorTexts, installService, other, resetModerationState, seedRoom, toastTexts } from './testing';

beforeEach(resetModerationState);
afterEach(() => {
  cleanup();
  resetI18n();
});

const tile = (peerId: string, kind: 'cam' | 'screen' = 'cam'): TileDescriptor => ({ id: tileIdOf(peerId, kind), peerId, kind, self: peerId === 'me' });

describe('tile menu items (Grid.tileMenuItems)', () => {
  it('gives a presenter the five actions on a camera tile, the destructive ones last and in danger tone', () => {
    seedRoom('presenter', [other('p1', 'guest', { media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: true, hand: false, rec: false, privacy: false } })]);
    const { result } = renderHook(() => useTileMenuItems());
    const items = result.current(tile('p1'));
    expect(items?.map((i) => i.id)).toEqual(['moderation.mute', 'moderation.hide', 'moderation.stopScreen', 'moderation.kick', 'moderation.ban']);
    expect(items?.filter((i) => i.tone === 'danger').map((i) => i.id)).toEqual(['moderation.kick', 'moderation.ban']);
    expect(result.current(tile('p1', 'screen'))?.map((i) => i.id)).toEqual(['moderation.stopScreen']);
  });

  it('gives nothing to a guest, nothing on the own tile and nothing for an unknown peer', () => {
    seedRoom('guest', [other('p1', 'guest')]);
    const { result } = renderHook(() => useTileMenuItems());
    expect(result.current(tile('p1'))).toBeUndefined();
    act(() => {
      roomStore.setState({ role: 'host' });
    });
    expect(result.current(tile('me'))).toBeUndefined();
    expect(result.current(tile('ghost'))).toBeUndefined();
  });

  it('keeps the array identity per tile until something it depends on changes', () => {
    seedRoom('presenter', [other('p1', 'guest'), other('p2', 'guest')]);
    const { result } = renderHook(() => useTileMenuItems());
    const a = result.current(tile('p1'));
    const b = result.current(tile('p2'));
    expect(result.current(tile('p1'))).toBe(a);
    act(() => {
      peersStore.getState().applyChanges('p2', { role: 'presenter' });
    });
    expect(result.current(tile('p1'))).toBe(a); // p1 did not change
    expect(result.current(tile('p2'))).not.toBe(b);
  });

  it('disables kick, ban and mute on the host for a presenter, with the reason in the label', () => {
    seedRoom('presenter', [other('h', 'host')]);
    const { result } = renderHook(() => useTileMenuItems());
    const items = result.current(tile('h')) ?? [];
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['moderation.mute']?.disabled).toBe(true);
    expect(byId['moderation.kick']?.disabled).toBe(true);
    expect(byId['moderation.ban']?.disabled).toBe(true);
    expect(byId['moderation.hide']?.disabled).toBe(false);
    expect(byId['moderation.kick']?.label).toMatch(/host cannot be targeted/);
  });

  it('drops the menu when the own role falls to guest', () => {
    seedRoom('presenter', [other('p1', 'guest')]);
    const { result, rerender } = renderHook(() => useTileMenuItems());
    expect(result.current(tile('p1'))).toBeDefined();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    rerender();
    expect(result.current(tile('p1'))).toBeUndefined();
  });
});

describe('ParticipantActions', () => {
  const row = (peerId: string, role: 'guest' | 'presenter' | 'host' = 'guest', isSelf = false) => <ParticipantActions peerId={peerId} isSelf={isSelf} name={`N-${peerId}`} role={role} />;

  it('renders nothing for a guest viewer or the self row', () => {
    seedRoom('guest', [other('p1', 'guest')]);
    const { container } = render(row('p1'));
    expect(container.innerHTML).toBe('');
    act(() => {
      roomStore.getState().setRole('host');
    });
    cleanup();
    const second = render(row('me', 'host', true));
    expect(second.container.innerHTML).toBe('');
  });

  it('mutes a participant and reports success only after the ack', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', [other('p1', 'guest')]);
    render(row('p1'));
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-p1' }));
    expect(toastTexts()).toEqual([]);
    await user.click(screen.getByRole('menuitem', { name: 'Mute' }));
    expect(service.mute).toHaveBeenCalledWith('p1');
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Muted N-p1']);
    });
  });

  it('reports a server refusal and a timeout as errors, never as success', async () => {
    await installErrorTexts({ 'error.auth.forbidden': 'You do not have permission to do that.', 'error.client.timeout': 'The server did not answer in time.' });
    const user = userEvent.setup();
    const service = installService({ ok: false, code: 'auth.forbidden' });
    seedRoom('presenter', [other('p1', 'guest')]);
    render(row('p1'));
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-p1' }));
    await user.click(screen.getByRole('menuitem', { name: 'Turn off camera' }));
    await waitFor(() => {
      expect(toastTexts()).toEqual(['You do not have permission to do that.']);
    });
    service.hide.mockResolvedValueOnce({ ok: false, code: 'client.timeout' });
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-p1' }));
    await user.click(screen.getByRole('menuitem', { name: 'Turn off camera' }));
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(2);
    });
    expect(toastTexts()[1]).toBe('The server did not answer in time.');
  });

  it('does not send the disabled action on the host', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', [other('h', 'host')]);
    render(row('h', 'host'));
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-h' }));
    const kick = screen.getByRole('menuitem', { name: /Remove from room/ });
    expect(kick.getAttribute('aria-disabled')).toBe('true');
    await user.click(kick);
    expect(service.kick).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('removes the open menu when the own role drops', async () => {
    const user = userEvent.setup();
    seedRoom('presenter', [other('p1', 'guest')]);
    render(row('p1'));
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-p1' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('button', { name: /Moderation actions/ })).toBeNull();
  });

  it('renders a hostile name as text', async () => {
    const user = userEvent.setup();
    const evil = '<img src=x onerror="alert(1)">';
    seedRoom('presenter', [other('p1', 'guest', { displayName: evil })]);
    const { container } = render(<ParticipantActions peerId="p1" isSelf={false} name={evil} role="guest" />);
    await user.click(screen.getByRole('button', { name: `Moderation actions for ${evil}` }));
    expect(container.querySelector('img')).toBeNull();
    expect(document.body.querySelector('img')).toBeNull();
  });
});

describe('kick and ban confirmation', () => {
  const setup = async (action: RegExp) => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', [other('p1', 'guest')]);
    render(
      <>
        <ParticipantActions peerId="p1" isSelf={false} name="N-p1" role="guest" />
        <ModerationDialogs />
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'Moderation actions for N-p1' }));
    await user.click(screen.getByRole('menuitem', { name: action }));
    return { user, service };
  };

  it('asks first, focuses the non destructive button, and sends nothing on cancel or Escape', async () => {
    const { user, service } = await setup(/Remove from room/);
    const dialog = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(service.kick).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(service.kick).not.toHaveBeenCalled();
  });

  it('kicks with the trimmed optional reason after the explicit confirmation', async () => {
    const { user, service } = await setup(/Remove from room/);
    await user.type(screen.getByLabelText('Reason (optional)'), '  spam  ');
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    expect(service.kick).toHaveBeenCalledWith('p1', 'spam');
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(toastTexts()).toEqual(['Removed N-p1 from the room']);
  });

  it('bans and says so when the server could only kick (presenter target)', async () => {
    const { user, service } = await setup(/Ban from room/);
    service.ban.mockResolvedValueOnce({ ok: true, banned: false });
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Ban' }));
    await waitFor(() => {
      expect(toastTexts()).toEqual(['N-p1 was removed but cannot be banned']);
    });
    expect(service.ban).toHaveBeenCalledWith('p1', undefined);
  });

  it('refuses a reason over 200 code points', async () => {
    const { user, service } = await setup(/Remove from room/);
    await user.click(screen.getByLabelText('Reason (optional)'));
    await user.paste('x'.repeat(201));
    expect(screen.getByRole('alert').textContent).toBe('The reason is too long.');
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' });
    await user.click(confirm);
    expect(service.kick).not.toHaveBeenCalled();
  });

  it('closes by itself when the target becomes the host while the actor is a presenter', async () => {
    await setup(/Remove from room/);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    act(() => {
      peersStore.getState().applyChanges('p1', { role: 'host' }); // a presenter facing the host
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('closes when the target leaves', async () => {
    await setup(/Ban from room/);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    act(() => {
      peersStore.getState().removePeer('p1');
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('closes when the own role drops', async () => {
    await setup(/Remove from room/);
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('TileMenu integration', () => {
  it('shows the items in the tile menu shell', async () => {
    const user = userEvent.setup();
    installService();
    seedRoom('host', [other('p1', 'guest')]);
    const { result } = renderHook(() => useTileMenuItems());
    render(<TileMenu participant="N-p1" items={result.current(tile('p1')) ?? []} />);
    await user.click(screen.getByRole('button', { name: 'Actions for N-p1' }));
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Mute', 'Turn off camera', 'Remove from room…', 'Ban from room…']);
  });
});
