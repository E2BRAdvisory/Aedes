import { beforeEach, describe, expect, it } from 'vitest';

import { chatStore, EMOJI_BURSTS_MAX } from './chatStore';

beforeEach(() => {
  chatStore.getState().reset();
});

describe('chatStore: room emoji bursts (P5-T02)', () => {
  it('keeps an emoji, drops a text that is not one', () => {
    expect(chatStore.getState().addBurst('\u{1F389}', 'p1', 1)).toBe(true);
    expect(chatStore.getState().addBurst('hello', 'p1', 2)).toBe(false);
    expect(chatStore.getState().addBurst('', 'p1', 3)).toBe(false);
    expect(chatStore.getState().bursts.map((b) => b.emoji)).toEqual(['\u{1F389}']);
  });

  it('is bounded: a flood keeps only the newest bursts', () => {
    for (let i = 0; i < EMOJI_BURSTS_MAX + 10; i++) chatStore.getState().addBurst('\u{1F44D}', 'p1', i);
    const bursts = chatStore.getState().bursts;
    expect(bursts).toHaveLength(EMOJI_BURSTS_MAX);
    expect(bursts.at(-1)?.ts).toBe(EMOJI_BURSTS_MAX + 9);
  });

  it('dropBurst removes one and ignores an unknown id; reset clears them (a new room starts clean)', () => {
    chatStore.getState().addBurst('\u{1F44D}', 'p1', 1);
    chatStore.getState().addBurst('\u{1F44F}', 'p1', 2);
    const [first, second] = chatStore.getState().bursts;
    chatStore.getState().dropBurst(first?.id ?? -1);
    chatStore.getState().dropBurst(9999);
    expect(chatStore.getState().bursts.map((b) => b.id)).toEqual([second?.id]);
    chatStore.getState().reset();
    expect(chatStore.getState().bursts).toEqual([]);
  });

  it('a reaction is idempotent per owner and emoji, and a ZWJ sequence is stored in the form the server relays', () => {
    chatStore.getState().addMessage({ id: 'm', conversation: 'all', from: 'p1', kind: 'text', text: 'x', ts: 1, editedTs: null, deleted: false, reactions: {} });
    chatStore.getState().react('m', 'p2', '\u{1F44D}', true);
    chatStore.getState().react('m', 'p2', '\u{1F44D}', true);
    expect(chatStore.getState().messages[0]?.reactions).toEqual({ '\u{1F44D}': ['p2'] });
    // U+200D is removed by the normalisation of 02 section 2.7: the key is what the server would deliver
    chatStore.getState().react('m', 'p3', '\u{1F469}\u{200D}\u{1F4BB}', true);
    expect(Object.keys(chatStore.getState().messages[0]?.reactions ?? {}).sort()).toEqual(['\u{1F44D}', '\u{1F469}\u{1F4BB}'].sort());
  });
});
