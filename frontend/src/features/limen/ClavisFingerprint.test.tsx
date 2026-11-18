import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService } from '../../app/services';
import { ClavisFingerprint, clavisUiState } from './ClavisFingerprint';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const ROOM = 'ae-room-1';
const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const PEER2 = '0190a5c2-7e00-7000-8000-000000000003';

beforeEach(() => {
  clavisService.reset({ forget: true });
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  clavisService.reset({ forget: true });
});

async function enable(): Promise<void> {
  window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
  await act(async () => {
    await clavisService.capture(ROOM);
  });
  act(() => {
    clavisService.installRelayCodec({ setRelayCodec: () => undefined });
  });
}

describe('ClavisFingerprint (Limen)', () => {
  it('renders nothing in a room without a key', () => {
    const { container } = render(<ClavisFingerprint />);
    expect(container.textContent).toBe('');
  });

  it('a malformed link says that the room is not end-to-end encrypted', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=bad`);
    await act(async () => {
      await clavisService.capture(ROOM);
    });
    render(<ClavisFingerprint />);
    expect(screen.getByRole('status').textContent).toBe('The key in this link is not valid: this room is not end-to-end encrypted.');
  });

  it('shows the fingerprint in monospace with the written state, and never the key', async () => {
    await enable();
    const { container } = render(<ClavisFingerprint />);
    const chip = screen.getByRole('button', { name: /Room key fingerprint 6f46 abcb 7b36 2371: Relay encrypted/ });
    expect(within(chip).getByText('6f46 abcb 7b36 2371').className).toBe('ae-clavis__digits');
    expect(within(chip).getByText('Relay encrypted')).toBeTruthy();
    expect(container.outerHTML).not.toContain(KEY);
    expect(container.outerHTML).not.toContain(KEY.replaceAll('-', '+'));
    expect(screen.getAllByRole('status').some((s) => s.textContent === 'Relay encrypted')).toBe(true); // announced politely
  });

  it('opens a panel from the keyboard-reachable button: compare aloud, and @ai bypasses the key', async () => {
    await enable();
    render(<ClavisFingerprint />);
    const chip = screen.getByRole('button', { name: /Room key fingerprint/ });
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/@ai/)).toBeNull();
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('group', { name: 'About the room key' });
    expect(chip.getAttribute('aria-controls')).toBe(panel.id);
    expect(within(panel).getByText(/Messages to @ai are readable by the server and the AI provider/)).toBeTruthy();
    expect(within(panel).getByText(/Compare these digits/)).toBeTruthy();
    fireEvent.keyDown(chip, { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  it('a peer with another key turns the state into "Different key" (text, not only colour)', async () => {
    await enable();
    render(<ClavisFingerprint />);
    act(() => {
      clavisService.noteFpMismatch(PEER2);
      clavisService.clearPeer(PEER2);
    });
    expect(screen.getByRole('button', { name: /Relay encrypted/ })).toBeTruthy();
    // a peer that sends in plaintext (it joined without the key) is a peer with a different key
    await act(async () => {
      await clavisService.relayCodec()?.unwrap?.({ id: PEER2, type: 'chat.relay', senderId: PEER, payload: { body: { msgId: PEER, text: 'x', kind: 'text', private: false } }, timestamp: 1 } as never);
    });
    expect(screen.getByRole('button', { name: /Different key/ }).closest('.ae-clavis')?.getAttribute('data-state')).toBe('different_key');
    expect(screen.getAllByRole('status').some((s) => s.textContent === 'Different key')).toBe(true);
  });

  it('a failed DTLS attestation raises the terracotta banner with role=alert and the count', async () => {
    await enable();
    render(<ClavisFingerprint />);
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => {
      clavisService.noteFpMismatch(PEER);
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Possible interception: the media of 1 participant(s) could not be verified against the room key, and those connections were closed.');
    expect(alert.className).toBe('ae-clavis__banner');
    expect(screen.getByRole('button', { name: /Possible interception/ }).closest('.ae-clavis')?.getAttribute('data-state')).toBe('mismatch');
    act(() => {
      clavisService.clearPeer(PEER);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the worst state wins', () => {
    const base = { status: 'on', fingerprint: 'x', differentKey: 0, unreadable: 0, mismatch: 0, persisted: true } as const;
    expect(clavisUiState(base)).toBe('verified');
    expect(clavisUiState({ ...base, unreadable: 1 })).toBe('verified'); // same kid, bad tag: silent drop, counted
    expect(clavisUiState({ ...base, differentKey: 1 })).toBe('different_key');
    expect(clavisUiState({ ...base, differentKey: 2, mismatch: 1 })).toBe('mismatch');
  });

  it('says what is guaranteed: same key, not who people are', async () => {
    await enable();
    render(<ClavisFingerprint />);
    fireEvent.click(screen.getByRole('button', { name: /Room key fingerprint/ }));
    expect(screen.getByText('Participants with the same digits use the same key. This does not verify who they are.')).toBeTruthy();
    expect(screen.queryByText(/^Verified$/)).toBeNull();
  });

  it('pending: no "active" chip until the codec is installed; then the chip appears', async () => {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    await act(async () => {
      await clavisService.capture(ROOM);
    });
    render(<ClavisFingerprint />);
    expect(screen.getByRole('status').textContent).toBe('Setting up the room key. Nothing is sent without it.');
    expect(screen.queryByRole('button')).toBeNull();
    act(() => {
      clavisService.installRelayCodec({ setRelayCodec: () => undefined });
    });
    expect(screen.getByRole('button', { name: /Relay encrypted/ })).toBeTruthy();
  });

  it('warns explicitly when the key could not be kept in the tab', async () => {
    const spy = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await enable();
    spy.mockRestore();
    render(<ClavisFingerprint />);
    fireEvent.click(screen.getByRole('button', { name: /Room key fingerprint/ }));
    expect(screen.getByText(/could not be saved in this tab/)).toBeTruthy();
  });
});
