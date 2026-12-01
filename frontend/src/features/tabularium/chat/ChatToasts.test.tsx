// P5-T01: toasts for the messages that arrive while the chat is not on screen.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../../i18n';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { peersStore } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { peerInfo } from '../../../store/testing';
import { uiStore } from '../../../store/uiStore';
import { toastQueue } from '../../../ui/toastQueue';
import { ChatToasts, TOAST_TEXT_MAX, messagesAfter, toastSnippet } from './ChatToasts';

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  conversation: 'all',
  from: 'p1',
  kind: 'text',
  text: `text ${id}`,
  ts: 1,
  editedTs: null,
  deleted: false,
  reactions: {},
  ...over,
});
const add = (...ms: ChatMessage[]): void => {
  act(() => {
    for (const m of ms) chatStore.getState().addMessage(m);
  });
};
const toasts = () => toastQueue.getSnapshot();

beforeEach(() => {
  chatStore.getState().reset();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' }), peerInfo('p2', { displayName: 'Bob' })]);
  roomStore.setState({ selfPeerId: 'me' });
  uiStore.getState().resetRoom();
  toastQueue.clear();
});
afterEach(() => {
  cleanup();
  toastQueue.clear();
  resetI18n();
  roomStore.setState({ selfPeerId: null });
});

describe('ChatToasts', () => {
  it('toasts an incoming message while the chat is not on screen, as text, with the author from the peers list', () => {
    render(<ChatToasts />);
    add(msg('a', { text: '**hi** <b>there</b>', fromName: 'Mallory' }));
    expect(toasts().map((t) => t.message)).toEqual(['Ada: **hi** <b>there</b>']);
    expect(toasts()[0]?.kind).toBe('info');
  });

  it('says so when the message is private', () => {
    render(<ChatToasts />);
    add(msg('a', { conversation: 'p1', text: 'psst' }));
    expect(toasts().map((t) => t.message)).toEqual(['Ada (private): psst']);
  });

  it('says nothing while the chat is on screen, for own messages, for deleted ones, or for the history present at mount', () => {
    add(msg('old'));
    render(<ChatToasts />);
    expect(toasts()).toEqual([]);
    act(() => {
      chatStore.getState().setViewing(true);
    });
    add(msg('a'));
    act(() => {
      chatStore.getState().setViewing(false);
    });
    add(msg('mine', { from: 'me' }), msg('gone', { deleted: true, text: '' }));
    expect(toasts()).toEqual([]);
  });

  it('one toast per conversation, updated in place: a burst does not pile up', () => {
    render(<ChatToasts />);
    add(msg('a', { text: 'one' }), msg('b', { text: 'two' }), msg('c', { text: 'three' }), msg('d', { conversation: 'p2', from: 'p2', text: 'psst' }));
    expect(toasts().map((t) => t.message)).toEqual(['Ada: three', 'Bob (private): psst']);
  });

  it('its button opens the Tabularium on that conversation', () => {
    render(<ChatToasts />);
    add(msg('a', { conversation: 'p1', text: 'psst' }));
    const toast = toasts()[0];
    expect(toast?.actionLabel).toBe('Open chat');
    act(() => {
      toast?.onAction?.();
    });
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'chat' });
    expect(chatStore.getState().activeConversation).toBe('p1');
  });

  it('stops listening when it unmounts', () => {
    const view = render(<ChatToasts />);
    view.unmount();
    add(msg('a'));
    expect(toasts()).toEqual([]);
  });

  it('a room reset (a new room) is not announced as a flood and starts clean', () => {
    render(<ChatToasts />);
    add(msg('a'));
    toastQueue.clear();
    act(() => {
      chatStore.getState().reset();
    });
    expect(toasts()).toEqual([]);
    add(msg('b'));
    expect(toasts().map((t) => t.message)).toEqual(['Ada: text b']);
  });
});

describe('toastSnippet and messagesAfter', () => {
  it('flattens white space and cuts at the limit in code points with an ellipsis', () => {
    expect(toastSnippet('a\n\n  b\tc')).toBe('a b c');
    const long = toastSnippet('\u{1F600}'.repeat(TOAST_TEXT_MAX + 5));
    expect(Array.from(long)).toHaveLength(TOAST_TEXT_MAX);
    expect(long.endsWith('…')).toBe(true);
    expect(toastSnippet('x'.repeat(TOAST_TEXT_MAX))).toHaveLength(TOAST_TEXT_MAX);
  });

  it('returns what follows the last seen id, everything when it is gone or unknown', () => {
    const list = [msg('a'), msg('b'), msg('c')];
    expect(messagesAfter(list, 'a').map((m) => m.id)).toEqual(['b', 'c']);
    expect(messagesAfter(list, 'c')).toEqual([]);
    expect(messagesAfter(list, 'zzz').map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(messagesAfter(list, null)).toHaveLength(3);
  });
});
