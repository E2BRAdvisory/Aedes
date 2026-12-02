/**
 * The emoji the chat offers (picker, quick reactions, room emoji). Plain data, no network.
 *
 * Every entry is a fixed point of the server's text normalisation (02 section 2.7): that rule removes U+200D (zero width joiner), so a
 * ZWJ sequence such as a "woman technologist" would reach the others as two separate emoji. Sequences that need no joiner (a skin tone
 * modifier, a regional-indicator flag, a text-presentation symbol with U+FE0F) survive and are included; `emoji.test.ts` keeps the list honest.
 */
export interface EmojiGroup {
  id: 'faces' | 'gestures' | 'symbols' | 'things';
  emoji: readonly string[];
}

export const EMOJI_GROUPS: readonly EmojiGroup[] = [
  {
    id: 'faces',
    emoji: ['😀', '😃', '😄', '😁', '😆', '😅', '😂', '🙂', '😉', '😊', '😍', '😘', '😎', '🤔', '😐', '😴', '😮', '😢', '😭', '😡', '🤯', '🥳', '🤗', '🙄'],
  },
  {
    id: 'gestures',
    emoji: ['👍', '👍🏽', '👎', '👏', '🙌', '🙏', '👋', '🤝', '✌️', '🤞', '👌', '💪', '👀', '🫡', '🤷', '🙋'],
  },
  {
    id: 'symbols',
    emoji: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🔥', '✨', '⭐', '💯', '✅', '❌', '❓', '❗', '🇮🇹', '🇪🇺'],
  },
  {
    id: 'things',
    emoji: ['🎉', '🎊', '🎁', '🚀', '💡', '📌', '📎', '📅', '☕', '🍕', '🌍', '🌞', '🌧️', '🎧', '💻', '📷'],
  },
];

/** The reactions offered first on a message. */
export const QUICK_REACTIONS: readonly string[] = ['👍', '❤️', '😂', '🎉', '😮', '🙏'];

/** The room emoji bar (floating reactions). */
export const ROOM_EMOJI: readonly string[] = ['👍', '👏', '❤️', '😂', '🎉', '😮', '🙏', '🔥'];
