// P5-T01: the Chat tab (conversations, message list, composer) over the stores and a fake chat engine.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setChat, type ChatApi, type ChatSendResult } from '../../../app/services';
import { ChatTextMaxLen } from '../../../core/signaling/protocol.gen';
import { resetI18n } from '../../../i18n';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { peersStore } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { peerInfo } from '../../../store/testing';
import { ChatTab } from './ChatTab';
import { MESSAGES_PAGE } from './MessageList';
import { preloadMarkdownBody } from './useMarkdownBody';
import { clearDrafts } from './drafts';

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  conversation: 'all',
  from: 'p1',
  kind: 'text',
  text: `text ${id}`,
  ts: 1_700_000_000_000,
  editedTs: null,
  deleted: false,
  reactions: {},
  ...over,
});

interface Fake {
  api: ChatApi;
  send: ReturnType<typeof vi.fn<ChatApi['send']>>;
}
function fakeChat(answer: ChatSendResult = { ok: true, msgId: 'm', missed: [] }): Fake {
  const send = vi.fn<ChatApi['send']>(() => Promise.resolve(answer));
  const nothing = () => Promise.resolve({ ok: true as const, missed: [] });
  return { api: { active: true, send, edit: nothing, remove: nothing, react: nothing, roomEmoji: () => ({ ok: true, missed: [] }) }, send };
}

let chat: Fake;

const add = (...messages: ChatMessage[]): void => {
  act(() => {
    for (const m of messages) chatStore.getState().addMessage(m);
  });
};
const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Message' });

beforeEach(async () => {
  await preloadMarkdownBody(); // the Markdown renderer is a lazy chunk
  chatStore.getState().reset();
  clearDrafts();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' }), peerInfo('p2', { displayName: 'Bob' })]);
  roomStore.setState({ selfPeerId: 'me' });
  chat = fakeChat();
  setChat(chat.api);
});
afterEach(() => {
  cleanup();
  setChat(null);
  resetI18n();
  roomStore.setState({ selfPeerId: null });
});

describe('ChatTab: structure and messages', () => {
  it('opens on the room conversation with an empty log, a message box and a labelled send button', () => {
    render(<ChatTab />);
    expect(screen.getByRole('navigation', { name: 'Conversations' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Everyone' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('log', { name: 'Chat messages' })).toBeTruthy();
    expect(screen.getByText('No messages yet. Say hello.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  });

  it('shows the author from the peers list, never a name carried by the message; own messages as "You"', () => {
    render(<ChatTab />);
    add(msg('a', { from: 'p1', fromName: 'Mallory' }), msg('b', { from: 'me', fromName: 'Me' }));
    const log = screen.getByRole('log');
    expect(within(log).getByText('Ada')).toBeTruthy();
    expect(within(log).queryByText('Mallory')).toBeNull();
    expect(within(log).getByText('You')).toBeTruthy();
  });

  it('keeps the name of someone who left (the one their message arrived with), or a neutral label when there is none', () => {
    render(<ChatTab />);
    add(msg('a', { from: 'gone', fromName: 'Zoe' }), msg('b', { from: 'gone2' }));
    const log = screen.getByRole('log');
    expect(within(log).getByText('Zoe')).toBeTruthy();
    expect(within(log).getByText('Former participant')).toBeTruthy();
  });

  it('renders the Markdown of a message and keeps hostile text inert', () => {
    render(<ChatTab />);
    add(msg('a', { text: '**bold** <img src=x onerror="window.__xss=1"> [x](javascript:alert(1))' }));
    const log = screen.getByRole('log');
    expect(log.querySelector('strong')?.textContent).toBe('bold');
    expect(log.querySelector('img, a[href^="javascript"]')).toBeNull();
    expect((window as unknown as Record<string, unknown>)['__xss']).toBeUndefined();
  });

  it('marks edited messages, shows a tombstone for deleted ones and a "Not delivered" note on a failed one', () => {
    render(<ChatTab />);
    add(msg('a', { text: 'old', editedTs: 5 }), msg('b', { deleted: true, text: '' }), msg('c', { from: 'me', failed: true }));
    const log = screen.getByRole('log');
    expect(within(log).getByText('(edited)')).toBeTruthy();
    expect(within(log).getByText('This message was deleted.')).toBeTruthy();
    expect(within(log).getByRole('status').textContent).toContain('Not delivered');
  });

  it('shows only the newest page of a long conversation and loads older messages on request', async () => {
    const many = Array.from({ length: MESSAGES_PAGE + 50 }, (_, i) => msg(`m${String(i).padStart(4, '0')}`));
    chatStore.setState({ messages: many });
    render(<ChatTab />);
    const log = screen.getByRole('log');
    expect(log.querySelectorAll('li.ae-chat__message')).toHaveLength(MESSAGES_PAGE);
    await userEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    expect(log.querySelectorAll('li.ae-chat__message')).toHaveLength(MESSAGES_PAGE + 50);
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('the log is reachable by keyboard so that it can be scrolled', () => {
    render(<ChatTab />);
    expect(screen.getByRole('log').getAttribute('tabindex')).toBe('0');
  });
});

describe('ChatTab: sending', () => {
  it('Enter sends the text to the room and empties the box; Shift+Enter writes a new line', async () => {
    const user = userEvent.setup();
    render(<ChatTab />);
    await user.type(box(), 'line one{Shift>}{Enter}{/Shift}line two');
    expect(box().value).toBe('line one\nline two');
    expect(chat.send).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(chat.send).toHaveBeenCalledWith({ text: 'line one\nline two' });
    expect(box().value).toBe('');
  });

  it('the Send button does the same, and is disabled for a blank message', async () => {
    const user = userEvent.setup();
    render(<ChatTab />);
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
    await user.type(box(), '   ');
    expect(send.disabled).toBe(true);
    await user.type(box(), 'hi');
    expect(send.disabled).toBe(false);
    await user.click(send);
    expect(chat.send).toHaveBeenCalledWith({ text: '   hi' });
  });

  it('an Enter that confirms an IME composition sends nothing', () => {
    render(<ChatTab />);
    fireEvent.change(box(), { target: { value: 'ni' } });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(chat.send).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(chat.send).toHaveBeenCalledTimes(1);
  });

  it('a message the engine refuses comes back into the box with the reason, announced as an alert', async () => {
    chat = fakeChat({ ok: false, code: 'invalid' });
    setChat(chat.api);
    const user = userEvent.setup();
    render(<ChatTab />);
    await user.type(box(), 'oops{Enter}');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('The message contains characters that cannot be sent');
    expect(box().value).toBe('oops');
  });

  it('a message nobody received stays in the list as "not delivered": the box is not refilled, the reason is shown', async () => {
    chat = fakeChat({ ok: false, code: 'undelivered', msgId: 'x' });
    setChat(chat.api);
    const user = userEvent.setup();
    render(<ChatTab />);
    await user.type(box(), 'hello{Enter}');
    expect((await screen.findByRole('alert')).textContent).toBe('The message was not delivered to anybody');
    expect(box().value).toBe('');
  });

  it('a partial delivery names the participants who missed it', async () => {
    chat = fakeChat({ ok: true, msgId: 'x', missed: ['p2', 'gone'] });
    setChat(chat.api);
    const user = userEvent.setup();
    render(<ChatTab />);
    await user.type(box(), 'hello{Enter}');
    expect((await screen.findByRole('status', { name: '' })).textContent).toBe('Not delivered to Bob, A participant');
  });

  it('text over the limit cannot be sent: counter, invalid state and an alert', () => {
    render(<ChatTab />);
    fireEvent.change(box(), { target: { value: 'x'.repeat(ChatTextMaxLen + 1) } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(`${String(ChatTextMaxLen + 1)}/${String(ChatTextMaxLen)}`)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('The message is too long');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(chat.send).not.toHaveBeenCalled();
  });

  it('exactly the limit, counted in code points, can be sent', () => {
    render(<ChatTab />);
    fireEvent.change(box(), { target: { value: '\u{1F600}'.repeat(ChatTextMaxLen) } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false);
  });

  it('without a live engine (before the join, after the exit) the box is disabled and says why', () => {
    setChat(null);
    render(<ChatTab />);
    expect(box().disabled).toBe(true);
    expect(box().getAttribute('placeholder')).toBe('You are not connected to the room');
  });

  it('the unsent text survives closing the panel, per conversation', async () => {
    const user = userEvent.setup();
    const first = render(<ChatTab />);
    await user.type(box(), 'half a thou');
    first.unmount();
    render(<ChatTab />);
    expect(box().value).toBe('half a thou');
    await user.click(screen.getByRole('combobox', { name: 'Start a private conversation' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Start a private conversation' }), 'p2');
    expect(box().value).toBe(''); // another conversation, another draft
    await user.click(screen.getByRole('button', { name: 'Everyone' }));
    expect(box().value).toBe('half a thou');
  });
});

describe('ChatTab: private conversations', () => {
  it('starts one from the list of participants and sends to that participant only', async () => {
    const user = userEvent.setup();
    render(<ChatTab />);
    add(msg('pub', { text: 'for everybody' }), msg('other', { conversation: 'p1', text: 'Ada thread' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Start a private conversation' }), 'p2');
    add(msg('priv', { conversation: 'p2', from: 'p2', text: 'only us', fromName: 'Bob' }));
    expect(screen.getByRole('button', { name: /Bob/ }).getAttribute('aria-current')).toBe('true');
    const log = screen.getByRole('log');
    expect(within(log).getByText('only us')).toBeTruthy();
    expect(within(log).queryByText('for everybody')).toBeNull();
    expect(within(log).queryByText('Ada thread')).toBeNull();
    expect(box().getAttribute('placeholder')).toBe('Message Bob privately');
    await user.type(box(), 'psst{Enter}');
    expect(chat.send).toHaveBeenCalledWith({ text: 'psst', to: 'p2' });
  });

  it('a participant who left leaves the conversation readable but closed to new messages', () => {
    render(<ChatTab />);
    add(msg('priv', { conversation: 'gone', from: 'gone', fromName: 'Zoe', text: 'bye' }));
    act(() => {
      chatStore.getState().setActiveConversation('gone');
    });
    expect(screen.getByRole('button', { name: /Zoe/ }).textContent).toContain('(left)');
    expect(box().disabled).toBe(true);
    expect(box().getAttribute('placeholder')).toBe('Zoe left the room');
    expect(within(screen.getByRole('log')).getByText('bye')).toBeTruthy();
  });

  it('the conversations of the room and of the assistant are not private; the assistant answers in its own tab', () => {
    render(<ChatTab />);
    add(msg('a', { conversation: 'ai', from: 'ai', text: 'I can help' }));
    act(() => {
      chatStore.getState().setActiveConversation('ai');
    });
    expect(screen.getByRole('button', { name: 'Assistant' }).getAttribute('aria-current')).toBe('true');
    expect(box().disabled).toBe(true);
    expect(box().getAttribute('placeholder')).toBe('The assistant answers in its own tab');
  });

  it('offers only the participants who have no conversation yet, and none when everybody has one', () => {
    render(<ChatTab />);
    const select = (): HTMLElement => screen.getByRole('combobox', { name: 'Start a private conversation' });
    expect(within(select()).getAllByRole('option').map((o) => o.textContent)).toEqual(['Ada', 'Bob']);
    add(msg('a', { conversation: 'p1' }), msg('b', { conversation: 'p2' }));
    expect(screen.queryByRole('combobox', { name: 'Start a private conversation' })).toBeNull();
  });
});

describe('ChatTab: unread', () => {
  it('counts what arrives in another conversation, with a text alternative, and clears it when the conversation opens', async () => {
    render(<ChatTab />);
    add(msg('a', { conversation: 'p1', text: 'private hi' }), msg('b', { conversation: 'p1' }));
    const ada = screen.getByRole('button', { name: /Ada/ });
    expect(within(ada).getByText('2 unread')).toBeTruthy();
    expect(chatStore.getState().unread).toEqual({ p1: 2 });
    await userEvent.click(ada);
    expect(chatStore.getState().unread).toEqual({});
    expect(within(screen.getByRole('button', { name: /Ada/ })).queryByText(/unread/)).toBeNull();
  });

  it('a message in the conversation on screen is read at once; once the panel is gone it counts as unread', () => {
    const view = render(<ChatTab />);
    expect(chatStore.getState().viewing).toBe(true);
    add(msg('a'));
    expect(chatStore.getState().unread).toEqual({});
    view.unmount();
    expect(chatStore.getState().viewing).toBe(false);
    add(msg('b'));
    expect(chatStore.getState().unread).toEqual({ all: 1 });
    render(<ChatTab />); // it opens on the conversation: read
    expect(chatStore.getState().unread).toEqual({});
  });
});
