// P5-T02: reactions, edit / delete, message menu, export, clear, maximise, emoji in the composer, link previews, sounds, chat=1.
import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../../app/features';
import { setChat, type ChatActionResult, type ChatApi } from '../../../app/services';
import { resetI18n } from '../../../i18n';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { peersStore } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { settingsStore } from '../../../store/settingsStore';
import { peerInfo } from '../../../store/testing';
import { TABULARIUM_WIDTH_DEFAULT, uiStore } from '../../../store/uiStore';
import { sounds } from '../../../ui/sounds';
import { toastQueue } from '../../../ui/toastQueue';
import { ChatSounds } from './ChatSounds';
import { ChatTab } from './ChatTab';
import { clearDrafts } from './drafts';
import { buildChatExport, exportFileName, hasExportable } from './exportChat';
import { linkKind } from './LinkPreview';
import { useOpenChatOnJoin } from './useOpenChatOnJoin';
import { preloadMarkdownBody } from './useMarkdownBody';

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

const ok: ChatActionResult = { ok: true, missed: [] };
interface Fake {
  api: ChatApi;
  edit: ReturnType<typeof vi.fn<ChatApi['edit']>>;
  remove: ReturnType<typeof vi.fn<ChatApi['remove']>>;
  react: ReturnType<typeof vi.fn<ChatApi['react']>>;
}
function fakeChat(): Fake {
  const edit = vi.fn<ChatApi['edit']>(() => Promise.resolve(ok));
  const remove = vi.fn<ChatApi['remove']>(() => Promise.resolve(ok));
  const react = vi.fn<ChatApi['react']>(() => Promise.resolve(ok));
  return { edit, remove, react, api: { active: true, send: () => Promise.resolve({ ok: true, msgId: 'm', missed: [] }), edit, remove, react, roomEmoji: () => ok } };
}

let chat: Fake;
const add = (...messages: ChatMessage[]): void => {
  act(() => {
    for (const m of messages) chatStore.getState().addMessage(m);
  });
};
const flags = (value: Record<string, Record<string, boolean>>): void => {
  act(() => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons(value) });
  });
};

beforeEach(async () => {
  await preloadMarkdownBody();
  chatStore.getState().reset();
  clearDrafts();
  toastQueue.clear();
  buttonFlagsStore.setState({ status: 'ready', flags: NO_BUTTON_FLAGS });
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
  uiStore.getState().resetRoom();
  vi.unstubAllGlobals();
});

describe('reactions', () => {
  it('shows a chip per emoji with its count and names, pressed when the local user used it; a click toggles it', async () => {
    add(msg('a', { reactions: { '\u{1F44D}': ['p1', 'me'], '\u{1F389}': ['p2'] } }));
    render(<ChatTab />);
    const mine = screen.getByRole('button', { name: /\u{1F44D} 2/u });
    expect(mine.getAttribute('aria-pressed')).toBe('true');
    expect(mine.getAttribute('title')).toBe('Ada, You');
    const other = screen.getByRole('button', { name: /\u{1F389} 1/u });
    expect(other.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(mine);
    expect(chat.react).toHaveBeenLastCalledWith('a', '\u{1F44D}', 'remove');
    await userEvent.click(other);
    expect(chat.react).toHaveBeenLastCalledWith('a', '\u{1F389}', 'add');
  });

  it('the add button offers the quick reactions, then closes; "More" opens the full picker', async () => {
    add(msg('a'));
    render(<ChatTab />);
    await userEvent.click(screen.getByRole('button', { name: 'Add a reaction' }));
    await userEvent.click(within(screen.getByRole('list', { name: 'Quick reactions' })).getByRole('button', { name: '\u{2764}\u{FE0F}' }));
    expect(chat.react).toHaveBeenCalledWith('a', '\u{2764}\u{FE0F}', 'add');
    expect(screen.queryByRole('list', { name: 'Quick reactions' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add a reaction' }));
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Emoji' })).getByRole('button', { name: '\u{1F600}' }));
    expect(chat.react).toHaveBeenLastCalledWith('a', '\u{1F600}', 'add');
  });

  it('a refused reaction says so; with chat.reactions off nothing is drawn; a deleted message has none', async () => {
    add(msg('a'), msg('gone', { deleted: true }));
    chat.react.mockResolvedValueOnce({ ok: false, code: 'not_found' });
    render(<ChatTab />);
    expect(screen.getAllByRole('button', { name: 'Add a reaction' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Add a reaction' }));
    await userEvent.click(screen.getByRole('button', { name: '\u{1F44D}' }));
    await vi.waitFor(() => {
      expect(toastQueue.getSnapshot().map((t) => t.message)).toContain('The reaction could not be sent');
    });
    flags({ chat: { reactions: false } });
    expect(screen.queryByRole('button', { name: 'Add a reaction' })).toBeNull();
  });
});

describe('message menu, edit and delete', () => {
  const open = async (name = 'Message actions') => {
    await userEvent.click(screen.getAllByRole('button', { name })[0] as HTMLElement);
  };

  it('offers edit and delete on an own message only, and never on a deleted one', async () => {
    add(msg('theirs'), msg('mine', { from: 'me' }), msg('gone', { from: 'me', deleted: true }));
    render(<ChatTab />);
    const menus = screen.getAllByRole('button', { name: 'Message actions' });
    expect(menus).toHaveLength(2);
    await userEvent.click(menus[0] as HTMLElement);
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy text' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(menus[1] as HTMLElement);
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
  });

  it('edits in place: Enter saves, the engine gets the new text, Escape cancels', async () => {
    add(msg('mine', { from: 'me', text: 'old' }));
    render(<ChatTab />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const box = screen.getByRole('textbox', { name: 'Edit message' });
    expect((box as HTMLTextAreaElement).value).toBe('old');
    await userEvent.clear(box);
    await userEvent.type(box, 'new{Enter}');
    expect(chat.edit).toHaveBeenCalledWith('mine', 'new');
    await vi.waitFor(() => {
      expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull();
    });
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull();
    expect(chat.edit).toHaveBeenCalledTimes(1);
  });

  it('keeps the edit box open with the reason when the engine refuses', async () => {
    add(msg('mine', { from: 'me', text: 'old' }));
    chat.edit.mockResolvedValueOnce({ ok: false, code: 'too_long' });
    render(<ChatTab />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Edit message' }), '!{Enter}');
    expect((await screen.findByRole('alert')).textContent).toBe('The message is too long');
    expect(screen.getByRole('textbox', { name: 'Edit message' })).toBeTruthy();
  });

  it('deletes through the engine and the message becomes a tombstone without actions', async () => {
    add(msg('mine', { from: 'me' }));
    chat.remove.mockImplementation((id) => {
      chatStore.getState().deleteMessage(id, 'me');
      return Promise.resolve(ok);
    });
    render(<ChatTab />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(chat.remove).toHaveBeenCalledWith('mine');
    expect(await screen.findByText('This message was deleted.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull();
  });

  it('chat.edit_delete off hides edit and delete even on an own message', async () => {
    flags({ chat: { edit_delete: false } });
    add(msg('mine', { from: 'me' }));
    render(<ChatTab />);
    await open();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('copies the text and pins / unpins a message (a pinned line shows above the log)', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }) as Navigator);
    add(msg('a', { text: 'remember **this**' }));
    render(<ChatTab />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy text' }));
    expect(writeText).toHaveBeenCalledWith('remember **this**');
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
    const note = screen.getByRole('note', { name: 'Pinned message' });
    expect(note.textContent).toContain('remember **this**');
    await userEvent.click(within(note).getByRole('button', { name: 'Unpin' }));
    expect(screen.queryByRole('note', { name: 'Pinned message' })).toBeNull();
  });

  it('reads a message aloud with speechSynthesis (Markdown marks removed) and hides the item when it does not exist', async () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    class Utterance {
      lang = '';
      constructor(readonly text: string) {}
    }
    vi.stubGlobal('speechSynthesis', { speak, cancel });
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
    add(msg('a', { text: 'hello **world** [site](https://example.org)' }));
    render(<ChatTab />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Read aloud' }));
    expect(cancel).toHaveBeenCalled();
    const spoken = speak.mock.calls[0]?.[0] as Utterance;
    expect(spoken.text).toBe('hello world site');
    expect(spoken.lang).toBe('en');
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'speechSynthesis');
    render(<ChatTab />);
    await open();
    expect(screen.queryByRole('menuitem', { name: 'Read aloud' })).toBeNull();
  });
});

describe('speech stops (review 1)', () => {
  const stubSpeech = () => {
    const cancel = vi.fn();
    class Utterance {
      lang = '';
      constructor(readonly text: string) {}
    }
    vi.stubGlobal('speechSynthesis', { speak: vi.fn(), cancel });
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
    return cancel;
  };

  it('unmounting the chat tab (drawer closed, another tab) cancels the speech', () => {
    const cancel = stubSpeech();
    const { unmount } = render(<ChatTab />);
    cancel.mockClear();
    unmount();
    expect(cancel).toHaveBeenCalled();
  });

  it('closing the drawer, losing the room and unmounting the room all cancel it', () => {
    const cancel = stubSpeech();
    uiStore.getState().openTabularium('chat');
    roomStore.setState({ connection: 'joined' });
    const { unmount } = render(<ChatSounds />);
    cancel.mockClear();
    act(() => {
      uiStore.getState().closeTabularium();
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    act(() => {
      roomStore.setState({ connection: 'lobby' });
    });
    expect(cancel).toHaveBeenCalledTimes(2);
    cancel.mockClear();
    unmount();
    expect(cancel).toHaveBeenCalled();
    roomStore.setState({ connection: 'idle' });
  });
});

describe('missed recipients (review 1)', () => {
  const messages = () => toastQueue.getSnapshot().map((t) => t.message);

  it('delete, edit and reaction toast how many participants missed the change', async () => {
    add(msg('mine', { from: 'me', text: 'old' }), msg('theirs'));
    chat.remove.mockResolvedValueOnce({ ok: true, missed: ['p1', 'p2'] });
    chat.edit.mockResolvedValueOnce({ ok: true, missed: ['p1'] });
    chat.react.mockResolvedValueOnce({ ok: true, missed: ['p2'] });
    render(<ChatTab />);
    const menus = screen.getAllByRole('button', { name: 'Message actions' });
    await userEvent.click(menus[0] as HTMLElement);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await vi.waitFor(() => {
      expect(messages()).toContain('Not delivered to 2 participants');
    });
    toastQueue.clear();
    add(msg('mine2', { from: 'me', text: 'old' }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Message actions' })[2] as HTMLElement);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Edit message' }), '!{Enter}');
    await vi.waitFor(() => {
      expect(messages()[0]).toMatch(/^Not delivered to 1 participant/); // the en plural forms are not loaded in unit tests: the key text shows
    });
    toastQueue.clear();
    await userEvent.click(screen.getAllByRole('button', { name: 'Add a reaction' })[0] as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: '\u{1F44D}' }));
    await vi.waitFor(() => {
      expect(messages()[0]).toMatch(/^Not delivered to 1 participant/); // the en plural forms are not loaded in unit tests: the key text shows
    });
  });

  it('nothing is said when everybody got it', async () => {
    add(msg('mine', { from: 'me' }));
    render(<ChatTab />);
    await userEvent.click(screen.getByRole('button', { name: 'Message actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await vi.waitFor(() => {
      expect(chat.remove).toHaveBeenCalled();
    });
    expect(messages()).toEqual([]);
  });
});

describe('XSS and links', () => {
  it('an image is never requested: a link card with its host stands in, and no <img> exists', async () => {
    add(msg('a', { text: '![cat](https://img.example.net/cat.png) and <img src=x onerror=alert(1)>' }));
    const { container } = render(<ChatTab />);
    const link = await screen.findByRole('link', { name: 'cat' });
    expect(link.getAttribute('href')).toBe('https://img.example.net/cat.png');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('img.example.net');
  });

  it('linkKind tells media by extension without any request', () => {
    expect(linkKind('https://a.example/x.PNG')).toBe('image');
    expect(linkKind('https://a.example/x.webm')).toBe('video');
    expect(linkKind('https://a.example/x.mp3?x=1')).toBe('audio');
    expect(linkKind('https://a.example/page')).toBe('link');
    expect(linkKind('nonsense')).toBe('link');
  });

  it('chat.markdown off shows the source as plain text', () => {
    flags({ chat: { markdown: false } });
    add(msg('a', { text: '**bold** text' }));
    const { container } = render(<ChatTab />);
    expect(container.querySelector('strong')).toBeNull();
    expect(screen.getByText('**bold** text')).toBeTruthy();
  });
});

describe('composer emoji', () => {
  const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Message' });

  it('inserts at the caret and leaves the caret after the emoji', async () => {
    render(<ChatTab />);
    await userEvent.type(box(), 'ab');
    box().setSelectionRange(1, 1);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    await userEvent.click(screen.getByRole('button', { name: '\u{1F600}' }));
    expect(box().value).toBe('a\u{1F600}b');
    expect(box().selectionStart).toBe(3);
    // a skin-tone sequence goes in whole
    await userEvent.click(screen.getByRole('button', { name: 'Gestures' }));
    await userEvent.click(screen.getByRole('button', { name: '\u{1F44D}\u{1F3FD}' }));
    expect(box().value).toBe('a\u{1F600}\u{1F44D}\u{1F3FD}b');
  });

  it('moves with the arrow keys (one tab stop), closes on Escape and returns to the box', async () => {
    render(<ChatTab />);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    const first = screen.getByRole('button', { name: '\u{1F600}' });
    first.focus();
    expect(first.tabIndex).toBe(0);
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement?.textContent).toBe('\u{1F603}');
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement?.textContent).toBe('\u{1F60A}');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it('chat.emoji off removes the button', () => {
    flags({ chat: { emoji: false } });
    render(<ChatTab />);
    expect(screen.queryByRole('button', { name: 'Insert an emoji' })).toBeNull();
  });
});

describe('export and clear', () => {
  const names: Record<string, string> = { me: 'Me', p1: 'Ada', p2: 'Bob' };
  const nameOf = (id: string): string | null => names[id] ?? null;

  it('groups per conversation (room first), leaves tombstones out, resolves names and keeps edits and reactions', () => {
    const data = buildChatExport(
      [
        msg('1', { text: 'hello', reactions: { '\u{1F44D}': ['p2', 'ghost'] }, editedTs: 5 }),
        msg('2', { conversation: 'p2', from: 'me', text: 'psst' }),
        msg('3', { deleted: true, text: '' }),
        msg('4', { text: 'reply', replyTo: '1' }),
      ],
      'room-1',
      new Date('2026-12-02T10:00:00Z'),
      nameOf,
    );
    expect(data).toMatchObject({ format: 'aedes-chat', version: 1, room: 'room-1', exportedAt: '2026-12-02T10:00:00.000Z' });
    expect(data.conversations.map((c) => [c.id, c.with, c.messages.map((m) => m.id)])).toEqual([
      ['all', null, ['1', '4']],
      ['p2', 'Bob', ['2']],
    ]);
    expect(data.conversations[0]?.messages[0]).toMatchObject({ fromName: 'Ada', edited: true, reactions: { '\u{1F44D}': ['Bob', null] } });
    expect(data.conversations[0]?.messages[1]?.replyTo).toBe('1');
    expect(hasExportable([msg('3', { deleted: true })])).toBe(false);
    expect(exportFileName('a b/c', new Date('2026-12-02T10:00:00Z'))).toBe('aedes-chat-a-b-c-2026-12-02.json');
  });

  it('the save button is disabled while empty and saves a JSON blob through a temporary link', async () => {
    const create = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<ChatTab />);
    const save = screen.getByRole('button', { name: 'Save the chat as a file' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    add(msg('a'));
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(save);
    expect(create).toHaveBeenCalledTimes(1);
    const blob = (create.mock.calls[0] as unknown as [Blob])[0];
    expect(JSON.parse(await blob.text())).toMatchObject({ format: 'aedes-chat', conversations: [{ id: 'all' }] });
    expect(click).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(revoke).toHaveBeenCalledWith('blob:x');
    });
    click.mockRestore();
  });

  it('clear asks first (focus on Cancel), empties this browser only, and chat.clear / chat.export off hide the buttons', async () => {
    add(msg('a'));
    render(<ChatTab />);
    await userEvent.click(screen.getByRole('button', { name: 'Clear the chat' }));
    const dialog = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(chatStore.getState().messages).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Clear the chat' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Clear' }));
    expect(chatStore.getState().messages).toEqual([]);
    flags({ chat: { clear: false, export: false } });
    expect(screen.queryByRole('button', { name: 'Clear the chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save the chat as a file' })).toBeNull();
  });
});

describe('drawer size', () => {
  it('maximise widens the drawer and the same button restores it; minimise closes it', async () => {
    uiStore.getState().setTabulariumWidth(TABULARIUM_WIDTH_DEFAULT);
    uiStore.getState().openTabularium('chat');
    vi.stubGlobal('innerWidth', 1600);
    render(<ChatTab />);
    await userEvent.click(screen.getByRole('button', { name: 'Maximise the chat' }));
    const wide = uiStore.getState().tabularium.width;
    expect(wide).toBeGreaterThan(TABULARIUM_WIDTH_DEFAULT);
    await userEvent.click(screen.getByRole('button', { name: 'Restore the chat size' }));
    expect(uiStore.getState().tabularium.width).toBe(TABULARIUM_WIDTH_DEFAULT);
    await userEvent.click(screen.getByRole('button', { name: 'Minimise the chat' }));
    expect(uiStore.getState().tabularium.open).toBe(false);
  });
});

describe('sounds and chat=1', () => {
  it('the sounds setting drives the player and a message from somebody else plays the tone (own and deleted ones do not)', () => {
    const play = vi.spyOn(sounds, 'play').mockResolvedValue(true);
    const enable = vi.spyOn(sounds, 'setEnabled');
    settingsStore.getState().set('sounds', false);
    const { unmount } = render(<ChatSounds />);
    expect(enable).toHaveBeenLastCalledWith(false);
    act(() => {
      settingsStore.getState().set('sounds', true);
    });
    expect(enable).toHaveBeenLastCalledWith(true);
    add(msg('a'));
    expect(play).toHaveBeenCalledWith('message');
    play.mockClear();
    add(msg('b', { from: 'me' }), msg('c', { deleted: true }));
    expect(play).not.toHaveBeenCalled();
    unmount();
    add(msg('d'));
    expect(play).not.toHaveBeenCalled();
    play.mockRestore();
    enable.mockRestore();
    settingsStore.getState().resetAll();
  });

  it('chat=1 opens the Chat tab once, when the room is joined, and never again', () => {
    uiStore.getState().resetRoom();
    const { rerender } = renderHook(({ c }) => {
      useOpenChatOnJoin(true, c);
    }, { initialProps: { c: 'connecting' } });
    expect(uiStore.getState().tabularium.open).toBe(false);
    rerender({ c: 'joined' });
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'chat' });
    act(() => {
      uiStore.getState().closeTabularium();
    });
    rerender({ c: 'reconnecting' });
    rerender({ c: 'joined' });
    expect(uiStore.getState().tabularium.open).toBe(false);
  });

  it('without chat=1 the drawer stays closed', () => {
    uiStore.getState().resetRoom();
    renderHook(() => {
      useOpenChatOnJoin(undefined, 'joined');
    });
    expect(uiStore.getState().tabularium.open).toBe(false);
  });
});

