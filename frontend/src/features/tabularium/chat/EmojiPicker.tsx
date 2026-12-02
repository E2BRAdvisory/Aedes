import { useRef, useState, type KeyboardEvent } from 'react';

import { useI18n } from '../../../i18n/react';
import { cx } from '../../../ui/internal/cx';
import { EMOJI_GROUPS, type EmojiGroup } from './emoji';

/** Columns of the grid (the arrow keys move by this many for Up and Down). */
export const EMOJI_COLUMNS = 8;

export interface EmojiPickerProps {
  /** Called with the chosen emoji; the picker stays open (the owner closes it). */
  onPick: (emoji: string) => void;
  /** Escape. */
  onClose?: () => void;
  /** Accessible name of the whole picker (already translated). */
  label: string;
  className?: string;
}

/**
 * A grid of emoji in groups. One tab stop for the grid (roving tabindex): arrows move, Home/End jump to the ends of the group,
 * Enter and Space choose, Escape closes. Plain buttons with the emoji as their text; nothing is fetched.
 */
export function EmojiPicker({ onPick, onClose, label, className }: EmojiPickerProps) {
  const { t } = useI18n();
  const [groupId, setGroupId] = useState<EmojiGroup['id']>('faces');
  const [cursor, setCursor] = useState(0);
  const grid = useRef<HTMLDivElement>(null);
  const group = EMOJI_GROUPS.find((g) => g.id === groupId) ?? EMOJI_GROUPS[0];
  const items = group?.emoji ?? [];

  const groupName = (id: EmojiGroup['id']): string => {
    switch (id) {
      case 'faces':
        return t('Faces', { ns: 'labels' });
      case 'gestures':
        return t('Gestures', { ns: 'labels' });
      case 'symbols':
        return t('Symbols', { ns: 'labels' });
      case 'things':
        return t('Things', { ns: 'labels' });
    }
  };

  const focusAt = (index: number) => {
    const next = Math.min(items.length - 1, Math.max(0, index));
    setCursor(next);
    grid.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    switch (event.key) {
      case 'ArrowRight':
        focusAt(cursor + (rtl ? -1 : 1));
        break;
      case 'ArrowLeft':
        focusAt(cursor + (rtl ? 1 : -1));
        break;
      case 'ArrowDown':
        focusAt(cursor + EMOJI_COLUMNS);
        break;
      case 'ArrowUp':
        focusAt(cursor - EMOJI_COLUMNS);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(items.length - 1);
        break;
      case 'Escape':
        if (onClose === undefined) return;
        onClose();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className={cx('ae-emoji', className)} role="group" aria-label={label}>
      <div className="ae-emoji__groups">
        {EMOJI_GROUPS.map((g) => (
          <button
            key={g.id}
            type="button"
            className="ae-emoji__group"
            aria-pressed={g.id === groupId}
            onClick={() => {
              setGroupId(g.id);
              setCursor(0);
            }}
          >
            {groupName(g.id)}
          </button>
        ))}
      </div>
      <div ref={grid} className="ae-emoji__grid" role="group" aria-label={groupName(groupId)} onKeyDown={onKeyDown}>
        {items.map((emoji, index) => (
          <button
            key={emoji}
            type="button"
            className="ae-emoji__item"
            tabIndex={index === cursor ? 0 : -1}
            onFocus={() => {
              setCursor(index);
            }}
            onClick={() => {
              onPick(emoji);
            }}
          >
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}
