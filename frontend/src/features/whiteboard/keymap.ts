/**
 * Keyboard shortcuts of the board (a table, no DOM). They are live only while a board is open and the focus is not in a
 * field (`Shortcuts.tsx`). The global shortcuts of the room (`core/input/shortcuts`: a v s h c o x r e k w d, plain letters
 * with no modifier) are never shadowed: tools use digits and the letters f t n i g, everything else needs Ctrl or Cmd, and
 * `keymap.test.ts` compares the table with the room's one. Matching uses `event.key`, like the global controller.
 */
import type { ToolId } from './constants';

export type BoardCommand = 'undo' | 'redo' | 'group' | 'ungroup' | 'clone' | 'delete' | 'grid' | 'image' | 'save' | 'help' | 'escape';
export type BoardAction = { readonly kind: 'tool'; readonly tool: ToolId } | { readonly kind: 'command'; readonly command: BoardCommand };

export interface KeyLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

/** Plain keys (no Ctrl/Cmd/Alt). */
export const PLAIN_KEYS: Readonly<Record<string, BoardAction>> = {
  '1': { kind: 'tool', tool: 'select' },
  '2': { kind: 'tool', tool: 'pencil' },
  '3': { kind: 'tool', tool: 'vanishing' },
  '4': { kind: 'tool', tool: 'eraser' },
  '5': { kind: 'tool', tool: 'line' },
  '6': { kind: 'tool', tool: 'arrow' },
  '7': { kind: 'tool', tool: 'rect' },
  '8': { kind: 'tool', tool: 'diamond' },
  '9': { kind: 'tool', tool: 'triangle' },
  '0': { kind: 'tool', tool: 'circle' },
  f: { kind: 'tool', tool: 'frame' },
  t: { kind: 'tool', tool: 'text' },
  n: { kind: 'tool', tool: 'note' },
  i: { kind: 'command', command: 'image' },
  g: { kind: 'command', command: 'grid' },
  Delete: { kind: 'command', command: 'delete' },
  Backspace: { kind: 'command', command: 'delete' },
  Escape: { kind: 'command', command: 'escape' },
  '?': { kind: 'command', command: 'help' },
};

/** Keys that need Ctrl (Windows, Linux) or Cmd (macOS), by `key` lower case; `shift` is the second column. */
export const MOD_KEYS: Readonly<Record<string, { readonly plain?: BoardCommand; readonly shift?: BoardCommand }>> = {
  z: { plain: 'undo', shift: 'redo' },
  y: { plain: 'redo' },
  d: { plain: 'clone' },
  g: { plain: 'group', shift: 'ungroup' },
  s: { plain: 'save' },
};

export function resolveShortcut(e: KeyLike): BoardAction | null {
  if (e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (mod) {
    const row = MOD_KEYS[e.key.toLowerCase()];
    const command = e.shiftKey ? row?.shift : row?.plain;
    return command === undefined ? null : { kind: 'command', command };
  }
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // Shift is only part of `?`; a capital letter is some other combination the browser or the OS may own
  if (e.shiftKey && key !== '?') return null;
  return Object.hasOwn(PLAIN_KEYS, key) ? (PLAIN_KEYS[key] ?? null) : null;
}

/** What the help dialog lists: the shortcut as typed and what it does (the label is looked up per language). */
export interface ShortcutRow {
  readonly keys: string;
  readonly action: BoardAction;
}

export const SHORTCUT_ROWS: readonly ShortcutRow[] = [
  ...(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'f', 't', 'n'] as const).map((k): ShortcutRow => ({ keys: k.toUpperCase(), action: PLAIN_KEYS[k] as BoardAction })),
  { keys: 'I', action: { kind: 'command', command: 'image' } },
  { keys: 'G', action: { kind: 'command', command: 'grid' } },
  { keys: 'Del', action: { kind: 'command', command: 'delete' } },
  { keys: 'Esc', action: { kind: 'command', command: 'escape' } },
  { keys: 'Ctrl+Z', action: { kind: 'command', command: 'undo' } },
  { keys: 'Ctrl+Shift+Z', action: { kind: 'command', command: 'redo' } },
  { keys: 'Ctrl+D', action: { kind: 'command', command: 'clone' } },
  { keys: 'Ctrl+G', action: { kind: 'command', command: 'group' } },
  { keys: 'Ctrl+Shift+G', action: { kind: 'command', command: 'ungroup' } },
  { keys: 'Ctrl+S', action: { kind: 'command', command: 'save' } },
  { keys: '?', action: { kind: 'command', command: 'help' } },
];
