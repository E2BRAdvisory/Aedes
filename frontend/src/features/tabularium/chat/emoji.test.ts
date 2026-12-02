import { describe, expect, it } from 'vitest';

import { normalizeChatEmoji } from '../../../store/chatStore';
import { EMOJI_GROUPS, QUICK_REACTIONS, ROOM_EMOJI } from './emoji';

const all = EMOJI_GROUPS.flatMap((g) => g.emoji);

describe('the emoji the chat offers', () => {
  it('every one survives the server normalisation unchanged and is an emoji by the server rule', () => {
    for (const e of [...all, ...QUICK_REACTIONS, ...ROOM_EMOJI]) {
      expect(normalizeChatEmoji(e), e).toBe(e);
      expect(Array.from(e).length).toBeLessThanOrEqual(16);
    }
  });

  it('holds no zero width joiner (the server would split such a sequence) and no duplicates', () => {
    for (const e of all) expect(e.includes('\u{200D}'), e).toBe(false);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps the sequences that need no joiner: a skin tone, a flag and a presentation selector', () => {
    expect(all).toContain('\u{1F44D}\u{1F3FD}');
    expect(all).toContain('\u{1F1EE}\u{1F1F9}');
    expect(all).toContain('\u{2764}\u{FE0F}');
  });

  it('the quick reactions and the room bar are picked from the picker set', () => {
    for (const e of [...QUICK_REACTIONS, ...ROOM_EMOJI]) expect(all, e).toContain(e);
  });

  it('a ZWJ sequence typed by hand is reduced to its parts, never kept half-joined', () => {
    expect(normalizeChatEmoji('\u{1F469}\u{200D}\u{1F4BB}')).toBe('\u{1F469}\u{1F4BB}');
  });
});
