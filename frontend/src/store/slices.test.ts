import { beforeEach, describe, expect, it } from 'vitest';

import { AI_BYOK_STORAGE_KEY, createAIStore, loadAIPrefs } from './aiStore';
import {
  CHAT_MAX_MESSAGES,
  CHAT_REACTIONS_MAX_PER_MESSAGE,
  CHAT_REACTORS_MAX_PER_EMOJI,
  type ChatMessage,
  chatStore,
  isValidEmoji,
  normalizeChatEmoji,
} from './chatStore';
import { collabStore, playerKindOf } from './collabStore';
import { mediaStore } from './mediaStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { createUIStore, loadUIPrefs, TABULARIUM_WIDTH_MAX, UI_STORAGE_KEY } from './uiStore';
import { peerInfo, poll } from './testing';
import type { StorageLike } from './settingsStore';

class Mem implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string): string | null {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v);
  }
  removeItem(k: string): void {
    this.data.delete(k);
  }
}

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  conversation: 'all',
  from: 'a',
  kind: 'text',
  text: id,
  ts: 1,
  editedTs: null,
  deleted: false,
  reactions: {},
  ...over,
});

describe('peersStore', () => {
  beforeEach(() => {
    peersStore.getState().reset();
  });

  it('upserts, patches status and removes; late events for a removed peer are ignored', () => {
    const s = peersStore.getState();
    s.upsertPeer(peerInfo('p1'));
    s.setPeerStatus('p1', { audio: false, hand: true });
    expect(peersStore.getState().peers.get('p1')?.status).toMatchObject({ audio: false, hand: true, hasAudio: true });
    s.removePeer('p1');
    s.setPeerPath('p1', 'relayed');
    s.setSpeaking('p1', true);
    expect(peersStore.getState().peers.size).toBe(0);
  });

  it('setPeers replaces the set (no stale peer) but keeps stream refs of survivors', () => {
    const s = peersStore.getState();
    s.upsertPeer(peerInfo('p1'));
    s.upsertPeer(peerInfo('p2'));
    const stream = {} as MediaStream;
    s.setPeerStream('p1', 'cam', stream);
    s.setPeers(peerInfo('me'), [peerInfo('p1')]);
    const st = peersStore.getState();
    expect([...st.peers.keys()]).toEqual(['p1']);
    expect(st.peers.get('p1')?.streams.cam).toBe(stream);
    expect(st.self?.peerId).toBe('me');
  });

  it('applyChanges updates the self view too and clears avatar on empty string', () => {
    const s = peersStore.getState();
    s.setPeers(peerInfo('me', { avatar: 'https://x/a.png' }), []);
    s.applyChanges('me', { avatar: '', role: 'host' });
    expect(peersStore.getState().self).toMatchObject({ avatar: null, role: 'host' });
  });

  it('keeps one pinned peer and clamps volumes', () => {
    const s = peersStore.getState();
    s.upsertPeer(peerInfo('p1'));
    s.upsertPeer(peerInfo('p2'));
    s.setPinned('p1');
    s.setPinned('p2');
    expect([...peersStore.getState().peers.values()].filter((p) => p.pinned).map((p) => p.peerId)).toEqual(['p2']);
    s.setLocalVolume('p1', 5);
    s.setSpeaking('p1', true, -3);
    expect(peersStore.getState().peers.get('p1')).toMatchObject({ localVolume: 1, volumeLevel: 0 });
  });

  it('removing a stream role only drops that role', () => {
    const s = peersStore.getState();
    s.upsertPeer(peerInfo('p1'));
    s.setPeerStream('p1', 'mic', {} as MediaStream);
    s.setPeerStream('p1', 'screen', {} as MediaStream);
    s.setPeerStream('p1', 'screen', null);
    expect(Object.keys(peersStore.getState().peers.get('p1')?.streams ?? {})).toEqual(['mic']);
  });
});

describe('chatStore', () => {
  beforeEach(() => {
    chatStore.getState().reset();
  });

  it('is idempotent by id and counts unread outside the active conversation only (while the panel is on screen)', () => {
    const c = chatStore.getState();
    c.setViewing(true);
    expect(c.addMessage(msg('1'))).toBe(true);
    expect(c.addMessage(msg('1'))).toBe(false);
    c.addMessage(msg('2', { conversation: 'p9' }));
    c.addMessage(msg('3', { conversation: 'p9' }), { own: true });
    expect(chatStore.getState().unread).toEqual({ p9: 1 });
    c.setActiveConversation('p9');
    expect(chatStore.getState().unread).toEqual({});
  });

  it('counts every incoming message as unread while the chat panel is not on screen, even in the active conversation', () => {
    const c = chatStore.getState();
    expect(chatStore.getState().viewing).toBe(false);
    c.addMessage(msg('1'));
    c.addMessage(msg('2', { conversation: 'p9' }));
    c.addMessage(msg('3'), { own: true });
    expect(chatStore.getState().unread).toEqual({ all: 1, p9: 1 });
    c.setViewing(true); // the panel opens on the active conversation: it is read, the others stay
    expect(chatStore.getState().unread).toEqual({ p9: 1 });
    c.addMessage(msg('4'));
    expect(chatStore.getState().unread).toEqual({ p9: 1 });
    c.setViewing(false);
    c.addMessage(msg('5'));
    expect(chatStore.getState().unread).toEqual({ all: 1, p9: 1 });
    chatStore.getState().reset();
    expect(chatStore.getState().viewing).toBe(false);
  });

  it('marks an own message that no path accepted as failed, once, and never a deleted one', () => {
    const c = chatStore.getState();
    c.addMessage(msg('1', { from: 'me' }), { own: true });
    c.addMessage(msg('2', { from: 'me' }), { own: true });
    c.markFailed('1');
    c.markFailed('1');
    c.markFailed('nope');
    c.deleteMessage('2', 'me');
    c.markFailed('2');
    const byId = new Map(chatStore.getState().messages.map((m) => [m.id, m]));
    expect(byId.get('1')?.failed).toBe(true);
    expect(byId.get('2')?.failed).toBeUndefined();
  });

  it('lets only the author edit or delete, and delete is final', () => {
    const c = chatStore.getState();
    c.addMessage(msg('1', { from: 'a' }));
    expect(c.editMessage('1', 'b', 'hijack', 5)).toBe(false);
    expect(c.editMessage('1', 'a', 'ok', 5)).toBe(true);
    expect(chatStore.getState().messages[0]).toMatchObject({ text: 'ok', editedTs: 5 });
    expect(c.deleteMessage('1', 'b')).toBe(false);
    expect(c.deleteMessage('1', 'a')).toBe(true);
    expect(c.editMessage('1', 'a', 'back', 6)).toBe(false);
    expect(chatStore.getState().messages[0]).toMatchObject({ deleted: true, text: '' });
  });

  it('keeps reactions idempotent per owner and removes empty emoji entries', () => {
    const c = chatStore.getState();
    c.addMessage(msg('1'));
    c.react('1', 'x', '\u{1F44D}', true);
    c.react('1', 'x', '\u{1F44D}', true);
    c.react('1', 'y', '\u{1F44D}', true);
    expect(chatStore.getState().messages[0]?.reactions['\u{1F44D}']).toEqual(['x', 'y']);
    c.react('1', 'x', '\u{1F44D}', false);
    c.react('1', 'y', '\u{1F44D}', false);
    expect(chatStore.getState().messages[0]?.reactions).toEqual({});
  });

  it('rejects 5000 distinct reactions from one peer beyond the caps, quickly', () => {
    const c = chatStore.getState();
    c.addMessage(msg('1'));
    const t0 = performance.now();
    for (let i = 0; i < 5000; i++) c.react('1', 'x', String.fromCodePoint(0x1f300 + i), true);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(Object.keys(chatStore.getState().messages[0]?.reactions ?? {})).toHaveLength(CHAT_REACTIONS_MAX_PER_MESSAGE);
  });

  it('caps reactors per emoji and rejects invalid emoji', () => {
    const c = chatStore.getState();
    c.addMessage(msg('1'));
    for (let i = 0; i < CHAT_REACTORS_MAX_PER_EMOJI + 20; i++) c.react('1', `p${i}`, '\u{1F44D}', true);
    expect(chatStore.getState().messages[0]?.reactions['\u{1F44D}']).toHaveLength(CHAT_REACTORS_MAX_PER_EMOJI);
    for (const bad of ['', 'abc', 'x'.repeat(100), '\u{1F44D}'.repeat(17)]) c.react('1', 'y', bad, true);
    expect(Object.keys(chatStore.getState().messages[0]?.reactions ?? {})).toEqual(['\u{1F44D}']);
    expect(isValidEmoji('\u{1F44D}')).toBe(true);
    expect(isValidEmoji('a')).toBe(false);
  });

  // Cases of backend/internal/protocol/chat_test.go TestPayloadsChatRoomEmoji; `ok` = Go accepts.
  const EMOJI_CASES: Array<[string, string, boolean]> = [
    ['grinning face', '\u{1F600}', true],
    ['skin tone modifier', '\u{1F44D}\u{1F3FD}', true],
    ['flag', '\u{1F1EE}\u{1F1F9}', true],
    ['keycap', '1\ufe0f\u20e3', true],
    ['heart with selector', '\u2764\ufe0f', true],
    ['zwj family', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', true],
    ['emoji next to text', 'ok \u{1F600}', true],
    ['16 code points', '\u{1F600}'.repeat(16), true],
    ['17 code points', '\u{1F600}'.repeat(17), false],
    ['empty', '', false],
    ['letters only', 'a', false],
    ['digits only', '123', false],
    ['copyright sign', '\u00a9', true],
    ['fully qualified copyright', '\u00a9\ufe0f', true],
    ['trade mark + arrow with selector', '\u2122\ufe0f\u2194\ufe0f', true],
    ['circled M', '\u24c2', true],
    ['any code point before FE0F', 'a\ufe0f', true],
    ['FE0F alone', '\ufe0f', false],
    ['arrow outside the table', '\u2190', false],
    ['(c)', '(c)', false],
    ['punctuation', '!?', false],
    ['only a bidi override', '\u202e', false],
    ['only whitespace', '   ', false],
    ['markup', '<b>', false],
    ['FE0F first after a stripped char', '\u200b\ufe0f', false],
    ['17 emoji where ZWJ joiners are stripped to 16', '\u{1F600}\u200d'.repeat(16), true],
    ['lone surrogate', '\ud83d', false],
  ];
  it.each(EMOJI_CASES)('emoji rule matches Go: %s', (_name, input, ok) => {
    expect(normalizeChatEmoji(input) !== null).toBe(ok);
  });

  it('normalises like the server and keys reactions by the canonical form', () => {
    expect(normalizeChatEmoji('\u{1F468}\u200d\u{1F469}')).toBe('\u{1F468}\u{1F469}');
    const c = chatStore.getState();
    c.addMessage(msg('1'));
    c.react('1', 'x', '\u{1F468}\u200d\u{1F469}', true);
    c.react('1', 'y', '\u{1F468}\u{1F469}', true);
    expect(chatStore.getState().messages[0]?.reactions).toEqual({ '\u{1F468}\u{1F469}': ['x', 'y'] });
  });

  it('rejects oversized text and non-https gif urls', () => {
    const c = chatStore.getState();
    expect(c.addMessage(msg('big', { text: 'x'.repeat(4001) }))).toBe(false);
    expect(c.addMessage(msg('ok', { text: 'x'.repeat(4000) }))).toBe(true);
    expect(c.addMessage(msg('g1', { kind: 'gif', gifUrl: 'http://x.test/a.gif' }))).toBe(false);
    expect(c.addMessage(msg('g2', { kind: 'gif', gifUrl: 'javascript:alert(1)' }))).toBe(false);
    expect(c.addMessage(msg('g3', { kind: 'gif', gifUrl: 'https://x.test/a.gif' }))).toBe(true);
    expect(c.editMessage('ok', 'a', 'y'.repeat(4001), 2)).toBe(false);
  });

  it('bounds memory and exports without deleted messages', () => {
    const c = chatStore.getState();
    for (let i = 0; i < CHAT_MAX_MESSAGES + 5; i++) c.addMessage(msg(`m${i}`));
    expect(chatStore.getState().messages).toHaveLength(CHAT_MAX_MESSAGES);
    expect(chatStore.getState().messages[0]?.id).toBe('m5');
    c.deleteMessage('m5', 'a');
    const exported = JSON.parse(chatStore.getState().exportJson()) as ChatMessage[];
    expect(exported.some((m) => m.id === 'm5')).toBe(false);
  });
});

describe('collabStore', () => {
  beforeEach(() => {
    collabStore.getState().reset();
  });

  it('upserts and removes polls', () => {
    const c = collabStore.getState();
    c.upsertPoll(poll('a'));
    c.upsertPoll(poll('a', 3));
    c.upsertPoll(poll('b'));
    expect(collabStore.getState().polls.map((p) => [p.id, p.totalVotes])).toEqual([['a', 3], ['b', 0]]);
    c.removePoll('a');
    expect(collabStore.getState().polls.map((p) => p.id)).toEqual(['b']);
  });

  it('whiteboard: the sync state is set as given (the model owns the version, the store never runs ahead of it)', () => {
    const c = collabStore.getState();
    expect(collabStore.getState().whiteboard).toMatchObject({ sync: 'idle', unreadable: 0, version: 0, objectCount: 0 });
    c.setWbSync({ sync: 'loading', version: 9, objectCount: 3 });
    c.setWbSync({ sync: 'ready', version: 4, unreadable: 1 }); // lower on purpose: another board (the room was recreated)
    expect(collabStore.getState().whiteboard).toMatchObject({ sync: 'ready', version: 4, objectCount: 3, unreadable: 1 });
    c.reset();
    expect(collabStore.getState().whiteboard).toMatchObject({ sync: 'idle', version: 0, objectCount: 0, unreadable: 0 });
  });

  it('replaces an interim caption of the same peer and bounds the list', () => {
    const c = collabStore.getState();
    c.addCaption({ peerId: 'a', text: 'he', final: false, lang: null, at: 1 });
    c.addCaption({ peerId: 'a', text: 'hello', final: true, lang: 'en', at: 2 });
    c.addCaption({ peerId: 'b', text: 'x', final: false, lang: null, at: 3 });
    c.addCaption({ peerId: 'a', text: 'next', final: true, lang: null, at: 4 });
    expect(collabStore.getState().captions.lines.map((l) => l.text)).toEqual(['hello', 'x', 'next']);
  });

  it('marks in-flight transfers of a departed peer as failed', () => {
    const c = collabStore.getState();
    const base = { peerId: 'p', direction: 'receive' as const, name: 'f', size: 10, bytes: 1 };
    c.updateTransfer({ ...base, transferId: 't1', state: 'active' });
    c.updateTransfer({ ...base, transferId: 't2', state: 'done' });
    c.failTransfersOf('p');
    const t = collabStore.getState().files.transfers;
    expect(t.get('t1')?.state).toBe('failed');
    expect(t.get('t2')?.state).toBe('done');
  });

  it('classifies player urls', () => {
    expect(playerKindOf('https://www.youtube.com/watch?v=1')).toBe('youtube');
    expect(playerKindOf('https://youtu.be/1')).toBe('youtube');
    expect(playerKindOf('https://x.test/a.MP3')).toBe('audio');
    expect(playerKindOf('https://x.test/a.mp4')).toBe('video');
    expect(playerKindOf('nonsense')).toBe('video');
  });
});

describe('mediaStore', () => {
  beforeEach(() => {
    mediaStore.getState().reset();
  });

  it('keeps MediaStream references and never reports a stream-less track as enabled', () => {
    const m = mediaStore.getState();
    const stream = {} as MediaStream;
    m.setLocalTrack('cam', stream, true);
    expect(mediaStore.getState().local.cam).toEqual({ stream, enabled: true });
    m.setLocalTrack('cam', null, true);
    expect(mediaStore.getState().local.cam).toEqual({ stream: null, enabled: false });
  });

  it('partial device selection keeps the others; recording idle clears timing', () => {
    const m = mediaStore.getState();
    m.select({ mic: 'a' });
    m.select({ cam: 'b' });
    expect(mediaStore.getState().selected).toEqual({ mic: 'a', cam: 'b', speaker: null });
    m.setRecording('recording', 5, 'video/webm');
    m.setRecording('idle');
    expect(mediaStore.getState().recording).toEqual({ state: 'idle', startedAt: null, mime: null });
    m.setEffect('vbg', 'image', 'img1');
    m.setEffect('vbg', 'blur');
    expect(mediaStore.getState().effects).toMatchObject({ vbg: 'blur', vbgImageId: 'img1' });
  });
});

describe('roomStore', () => {
  it('resetRoom forgets the room but keeps session data', () => {
    const r = roomStore.getState();
    r.setSession('me', { features: {} as never, limits: {} as never, server: { version: '1' }, identity: {} as never }, 5);
    r.setConnection('joined');
    r.setDenied('locked');
    r.resetRoom();
    const s = roomStore.getState();
    expect(s.connection).toBe('idle');
    expect(s.deniedReason).toBeNull();
    expect(s.selfPeerId).toBe('me');
    expect(s.serverInfo?.server.version).toBe('1');
    expect(s.clockOffsetMs).toBe(5);
  });
});

describe('aiStore', () => {
  const provider = (id: string, models: string[]) => ({ id, name: id, defaultModel: models[0] ?? '', models, hasServerKey: true });

  it('appends contiguous chunks, ignores duplicates and lets done repair gaps', () => {
    const ai = createAIStore(null);
    const base = { requestId: 'r', requestedBy: 'p' };
    ai.getState().appendChunk({ ...base, seq: 0, delta: 'he', prompt: 'hi', model: 'm' });
    ai.getState().appendChunk({ ...base, seq: 0, delta: 'he' });
    ai.getState().appendChunk({ ...base, seq: 1, delta: 'llo' });
    expect(ai.getState().streams['r']).toMatchObject({ text: 'hello', nextSeq: 2, prompt: 'hi', model: 'm', status: 'streaming' });
    ai.getState().finish('r', 'hello world', 'stop');
    ai.getState().appendChunk({ ...base, seq: 2, delta: 'late' });
    expect(ai.getState().streams['r']).toMatchObject({ text: 'hello world', status: 'done' });
  });

  it('records an error stream', () => {
    const ai = createAIStore(null);
    ai.getState().fail('r', 'rate.limited', 'slow down', 'p');
    expect(ai.getState().streams['r']).toMatchObject({ status: 'error', errorCode: 'rate.limited' });
  });

  it('keeps the BYOK key out of the serialisable state and persists it only on opt-in under aedes.ai.byok.v1', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    ai.getState().select('ollama', 'llama');
    ai.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.5 });
    ai.getState().setByokKey('sk-secret', false);
    expect(JSON.stringify(ai.getState())).not.toContain('sk-secret');
    expect(ai.getState().hasByokKey).toBe(true);
    expect(ai.getByokKey()).toBe('sk-secret');
    expect([...mem.data.values()].join('')).not.toContain('sk-secret');
    expect(createAIStore(mem).getByokKey()).toBeNull();
    expect(createAIStore(mem).getState().selected).toEqual({ providerId: 'ollama', model: 'llama' });
    ai.getState().setByokKey('sk-secret', true);
    expect(JSON.parse(mem.data.get(AI_BYOK_STORAGE_KEY) ?? '{}')).toEqual({
      version: 1, baseUrl: 'https://llm.test/v1', apiKey: 'sk-secret', model: 'm', params: { temperature: 0.5 },
    });
    const again = createAIStore(mem);
    expect(again.getByokKey()).toBe('sk-secret');
    expect(again.getState().byok).toEqual({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.5 });
    expect(JSON.stringify(again.getState())).not.toContain('sk-secret');
    ai.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm2', temperature: 0.5 });
    expect(mem.data.get(AI_BYOK_STORAGE_KEY)).toContain('"m2"');
    ai.getState().forgetByok();
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);
    expect(ai.getByokKey()).toBeNull();
    expect(ai.getState().byok).toBeNull();
  });

  it('drops a persisted provider the server no longer offers and repairs a vanished model', () => {
    const ai = createAIStore(null);
    ai.getState().select('gone', 'x');
    ai.getState().setProviders([provider('a', ['m1'])]);
    expect(ai.getState().selected).toEqual({ providerId: null, model: null });
    ai.getState().select('a', 'old');
    ai.getState().setProviders([provider('a', ['m1', 'm2'])]);
    expect(ai.getState().selected).toEqual({ providerId: 'a', model: 'm1' });
  });

  it('accepts only https BYOK base urls without userinfo, from setByok and from storage', () => {
    const ai = createAIStore(null);
    const cfg = (baseUrl: string) => ({ baseUrl, model: 'm', temperature: 1 });
    expect(ai.getState().setByok(cfg('https://llm.test/v1'))).toBe(true);
    for (const bad of [
      'http://169.254.169.254/latest', 'http://127.0.0.1:11434/v1', 'javascript:alert(1)', 'https://u:p@llm.test/v1',
      'https://user@llm.test', 'https://llm.test/v1#frag', 'ftp://x.test', 'not a url', '', 'file:///etc/passwd',
    ]) expect(ai.getState().setByok(cfg(bad))).toBe(false);
    expect(ai.getState().byok?.baseUrl).toBe('https://llm.test/v1');
    expect(ai.getState().setByok({ baseUrl: 'https://x.test', model: '', temperature: 1 })).toBe(false);

    const hostile: unknown[] = [
      { version: 1, baseUrl: 'http://169.254.169.254', apiKey: 'k', model: 'm', params: { temperature: 1 } },
      { version: 1, baseUrl: 'javascript:alert(1)', apiKey: 'k', model: 'm', params: { temperature: 1 } },
      { version: 1, baseUrl: 'https://u:p@h.test', apiKey: 'k', model: 'm', params: { temperature: 1 } },
      { version: 1, baseUrl: 42, apiKey: 'k', model: 'm', params: { temperature: 1 } },
      { version: 1, baseUrl: 'https://h.test', apiKey: 7, model: 'm', params: { temperature: 1 } },
      { version: 1, baseUrl: 'https://h.test', apiKey: 'k', model: 'm', params: 'x' },
    ];
    for (const blob of hostile) {
      const mem = new Mem();
      mem.setItem(AI_BYOK_STORAGE_KEY, JSON.stringify(blob));
      const loaded = createAIStore(mem);
      expect(loaded.getByokKey()).toBeNull();
      expect(loaded.getState().byok).toBeNull();
      expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);
    }
  });

  it('ignores corrupt or future AI prefs and a throwing storage', () => {
    expect(loadAIPrefs({ version: 99, selected: { providerId: 'x' } }).selected.providerId).toBeNull();
    expect(loadAIPrefs('junk').selected.providerId).toBeNull();
    const mem = new Mem();
    mem.setItem(AI_BYOK_STORAGE_KEY, JSON.stringify({ version: 1, baseUrl: 'u', apiKey: 'k', model: 'm', params: { temperature: 9 } }));
    expect(createAIStore(mem).getByokKey()).toBeNull();
    const bad: StorageLike = {
      getItem: () => {
        throw new Error('x');
      },
      setItem: () => {
        throw new Error('x');
      },
      removeItem: () => {
        throw new Error('x');
      },
    };
    const ai = createAIStore(bad);
    expect(() => {
      ai.getState().select('a', 'b');
      ai.getState().setByokKey('k', true);
      ai.getState().setByokKey(null, false);
      ai.getState().forgetByok();
    }).not.toThrow();
  });

  it('resetRoom keeps selection and BYOK but drops streams, summary and policy', () => {
    const ai = createAIStore(null);
    ai.getState().select('a', 'b');
    ai.getState().appendChunk({ requestId: 'r', requestedBy: 'p', seq: 0, delta: 'x' });
    ai.getState().setSummary('s');
    ai.getState().resetRoom();
    expect(ai.getState().streams).toEqual({});
    expect(ai.getState().summary).toBeNull();
    expect(ai.getState().selected.providerId).toBe('a');
  });
});

describe('uiStore', () => {
  it('manages panels and toasts with stable ids and a bounded queue', () => {
    const ui = createUIStore(null);
    ui.getState().open('settings');
    ui.getState().open('settings');
    expect(ui.getState().panels).toEqual(['settings']);
    const a = ui.getState().toast('info', 'one');
    const b = ui.getState().toast('error', 'two');
    expect(b).toBeGreaterThan(a);
    ui.getState().dismissToast(a);
    expect(ui.getState().toasts.map((t) => t.message)).toEqual(['two']);
    for (let i = 0; i < 50; i++) ui.getState().toast('info', `t${i}`);
    expect(ui.getState().toasts.length).toBeLessThanOrEqual(20);
  });

  it('persists only the tabularium width (clamped) and restores it', () => {
    const mem = new Mem();
    const ui = createUIStore(mem);
    ui.getState().setTabulariumWidth(10_000);
    expect(ui.getState().tabularium.width).toBe(TABULARIUM_WIDTH_MAX);
    expect(JSON.parse(mem.data.get(UI_STORAGE_KEY) ?? '{}')).toEqual({ version: 1, tabulariumWidth: TABULARIUM_WIDTH_MAX });
    expect(createUIStore(mem).getState().tabularium.width).toBe(TABULARIUM_WIDTH_MAX);
    ui.getState().openTabularium('files');
    ui.getState().pin('p');
    ui.getState().resetRoom();
    expect(ui.getState().tabularium).toMatchObject({ open: false, width: TABULARIUM_WIDTH_MAX });
    expect(ui.getState().pinnedTile).toBeNull();
  });

  it('boots on corrupt or future prefs', () => {
    expect(loadUIPrefs({ version: 2, tabulariumWidth: 400 }).tabulariumWidth).toBe(340);
    expect(loadUIPrefs({ version: 1, tabulariumWidth: 'wide' }).tabulariumWidth).toBe(340);
    expect(loadUIPrefs(null).tabulariumWidth).toBe(340);
  });
});
