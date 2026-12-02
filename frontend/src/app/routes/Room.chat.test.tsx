// P5-T01: the chat mounted in the room page over the real runtime (relay fallback on the wire, private messages, incoming messages, #clavis, lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClavisKey, parseClavisValue } from '../../core/crypto/clavis';
import { createSealingRelayCodec } from '../../core/signaling/codec';
import { OTHER_PEER, SELF_PEER, type MockSocket } from '../../core/signaling/testing/MockSignalingBus';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { chatStore } from '../../store/chatStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { uiStore } from '../../store/uiStore';
import { toastQueue } from '../../ui/toastQueue';
import { bootRig, otherPeer, ROOM, settle, type Rig } from '../roomTesting';
import { clavisService, getChat, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { preloadMarkdownBody } from '../../features/tabularium/chat/useMarkdownBody';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const MSG = '0190a5c2-7e00-7000-8000-0000000000c1';
const REQ = '0190a5c2-7e00-7000-8000-0000000000a1';

let rig: Rig;
let stubs: { restore: () => void };
let relayAnswer: 'ack' | 'refuse';

async function mountRoom(): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  await r.runtime.dispose();
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'chat.relay') {
      if (relayAnswer === 'ack') r.mock.ack(socket, frame.id, true, { delivered: 1 });
      else r.mock.ack(socket, frame.id, false, undefined, 'peer.not_found');
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const sock = (): MockSocket => rig.mock.sockets[rig.mock.sockets.length - 1] as MockSocket;
const relays = () => rig.mock.sockets.flatMap((s) => s.framesOf('chat.relay'));
const incoming = async (payload: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> => {
  await act(async () => {
    rig.mock.push(sock(), 'chat.relay', payload, { senderId: OTHER_PEER, roomId: ROOM, ...extra });
    await settle(30);
  });
};
const openChat = async (): Promise<void> => {
  await act(async () => {
    uiStore.getState().openTabularium('chat');
    await import('../../features/tabularium/chat/ChatTab'); // the chat tab is a lazy chunk (P5-T02)
  });
};
const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Message' });
const send = async (u: ReturnType<typeof userEvent.setup>, text: string): Promise<void> => {
  await u.type(box(), `${text}{Enter}`);
  await act(async () => {
    await settle(30);
  });
};

beforeEach(async () => {
  await preloadMarkdownBody(); // the Markdown renderer is a lazy chunk
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  uiStore.setState({ toasts: [] });
  toastQueue.clear();
  relayAnswer = 'ack';
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  toastQueue.clear();
  resetI18n();
  vi.useRealTimers();
});

describe('Room: chat, sending', () => {
  it('a public message to a peer whose DataChannel is not open goes through the server, to that peer only, and shows at once in the list', async () => {
    await mountRoom();
    await openChat();
    await send(user(), 'hello **room**');
    const frames = relays();
    expect(frames).toHaveLength(1);
    expect(frames[0]).not.toHaveProperty('targetPeerId');
    expect(frames[0]?.payload['recipients']).toEqual([OTHER_PEER]);
    expect(frames[0]?.payload['body']).toMatchObject({ text: 'hello **room**', kind: 'text', private: false });
    const log = screen.getByRole('log');
    expect(within(log).getByText('You')).toBeTruthy();
    expect(log.querySelector('strong')?.textContent).toBe('room');
    expect(chatStore.getState().messages).toHaveLength(1);
  });

  it('a private message is addressed to its recipient with no list of recipients, and lands in the conversation with them', async () => {
    await mountRoom();
    await openChat();
    const u = user();
    await u.selectOptions(screen.getByRole('combobox', { name: 'Start a private conversation' }), OTHER_PEER);
    await send(u, 'psst');
    const frames = relays();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ targetPeerId: OTHER_PEER });
    expect(frames[0]?.payload).not.toHaveProperty('recipients');
    expect(frames[0]?.payload['body']).toMatchObject({ text: 'psst', private: true });
    expect(chatStore.getState().messages[0]).toMatchObject({ conversation: OTHER_PEER, to: OTHER_PEER });
    // the room conversation does not show it
    await u.click(screen.getByRole('button', { name: 'Everyone' }));
    expect(within(screen.getByRole('log')).queryByText('psst')).toBeNull();
  });

  it('a relay the server refuses leaves the message in the list marked as not delivered, with the reason', async () => {
    relayAnswer = 'refuse';
    await mountRoom();
    await openChat();
    await send(user(), 'anyone there?');
    expect(within(screen.getByRole('log')).getByText('Not delivered')).toBeTruthy();
    expect(document.querySelector('.ae-chat__composer [role="alert"]')?.textContent).toBe('The message was not delivered to anybody');
  });

  it('alone in the room nothing is sent and the message is still shown', async () => {
    const r = bootRig([]);
    await r.runtime.dispose();
    const installed = installRoomRuntime(r.env);
    rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
    render(<Room request={request} />);
    await act(async () => {
      await settle(100);
    });
    await openChat();
    await send(user(), 'note');
    expect(relays()).toEqual([]);
    expect(chatStore.getState().messages).toHaveLength(1);
  });
});

describe('Room: chat, receiving', () => {
  it('shows a relayed message under the name of the sender in the peers list, and a toast while the chat is closed', async () => {
    await mountRoom();
    await incoming({ body: { msgId: MSG, text: 'hi from **bold**', kind: 'text', private: false } });
    expect(toastQueue.getSnapshot().map((t) => t.message)).toEqual(['Bo: hi from **bold**']);
    await openChat();
    const log = screen.getByRole('log');
    expect(within(log).getByText('Bo')).toBeTruthy();
    expect(log.querySelector('strong')?.textContent).toBe('bold');
    expect(chatStore.getState().unread).toEqual({});
  });

  it('a private relayed message opens its own conversation and counts as unread there', async () => {
    await mountRoom();
    await openChat();
    await incoming({ body: { msgId: MSG, text: 'just you', kind: 'text', private: true } }, { targetPeerId: SELF_PEER });
    expect(within(screen.getByRole('log')).queryByText('just you')).toBeNull();
    const conversation = within(screen.getByRole('navigation', { name: 'Conversations' })).getByRole('button', { name: /Bo/ });
    expect(within(conversation).getByText('1 unread')).toBeTruthy();
    await user().click(conversation);
    expect(within(screen.getByRole('log')).getByText('just you')).toBeTruthy();
  });

  it('hostile text in a relayed message is rendered inert', async () => {
    await mountRoom();
    await openChat();
    await incoming({ body: { msgId: MSG, text: '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script> [a](javascript:window.__xss=3)', kind: 'text', private: false } });
    const log = screen.getByRole('log');
    expect(log.querySelector('img, script, a[href^="javascript"]')).toBeNull();
    expect((window as unknown as Record<string, unknown>)['__xss']).toBeUndefined();
  });

  it('shows a message once when the server delivers the same one twice', async () => {
    await mountRoom();
    const body = { msgId: MSG, text: 'once', kind: 'text', private: false };
    await incoming({ body });
    await incoming({ body });
    expect(chatStore.getState().messages).toHaveLength(1);
  });
});

describe('Room: chat with #clavis', () => {
  async function mountWithKey(): Promise<void> {
    window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
    await clavisService.capture(ROOM);
    await mountRoom();
  }

  it('the relayed body leaves sealed, bound to its frame: the text is not on the wire', async () => {
    await mountWithKey();
    await openChat();
    await send(user(), 'a secret');
    await vi.waitFor(() => {
      expect(relays()).toHaveLength(1);
    });
    const frame = relays()[0] as { id: string; payload: Record<string, unknown> };
    expect(JSON.stringify(frame)).not.toContain('a secret');
    const body = frame.payload['body'] as Record<string, unknown>;
    expect(body['enc']).toBe('A256GCM');
    const key = await ClavisKey.derive(parseClavisValue(KEY) as Uint8Array, ROOM);
    expect(await key.open('chat', frame.id, body, 16384)).toMatchObject({ ok: true, value: { text: 'a secret' } });
  });

  it('a sealed relayed message is opened and shown', async () => {
    await mountWithKey();
    await openChat();
    const key = await ClavisKey.derive(parseClavisValue(KEY) as Uint8Array, ROOM);
    const sealed = (await createSealingRelayCodec(key).wrap?.({ id: REQ, type: 'chat.relay', payload: { body: { msgId: MSG, text: 'opened', kind: 'text', private: false } }, timestamp: 1 } as never)) as unknown as { payload: Record<string, unknown> };
    await incoming(sealed.payload, { id: REQ });
    await vi.waitFor(() => {
      expect(within(screen.getByRole('log')).getByText('opened')).toBeTruthy();
    });
  });
});

describe('Room: chat, lifetime', () => {
  it('the engine exists with the visit and is gone with it: no listener left, the box is closed', async () => {
    const r = await mountRoom();
    expect(getChat().active).toBe(true);
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(getChat().active).toBe(false);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
  });
});
