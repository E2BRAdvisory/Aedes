import { describe, expect, it } from 'vitest';

import { listShortcuts } from '../../app/services';
import { TOOL_IDS } from './constants';
import { MOD_KEYS, PLAIN_KEYS, resolveShortcut, SHORTCUT_ROWS, type KeyLike } from './keymap';

const key = (k: string, over: Partial<KeyLike> = {}): KeyLike => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over });

describe('whiteboard keymap', () => {
  it('never shadows a global room shortcut (plain keys of core/input/shortcuts)', () => {
    const global = new Set(listShortcuts().map((s) => s.key.toLowerCase()));
    expect(global.size).toBeGreaterThan(5);
    for (const k of Object.keys(PLAIN_KEYS)) expect(global.has(k.toLowerCase()), k).toBe(false);
    // Shift is part of `?` only: a capital letter or Shift+digit is some other combination
    for (const k of Object.keys(PLAIN_KEYS)) if (k !== '?') expect(resolveShortcut(key(k, { shiftKey: true })), `Shift+${k}`).toBeNull();
  });

  it('every tool has a key, and every key resolves', () => {
    const tools = new Set(Object.values(PLAIN_KEYS).flatMap((a) => (a.kind === 'tool' ? [a.tool] : [])));
    for (const id of TOOL_IDS) expect(tools.has(id), id).toBe(true);
    expect(resolveShortcut(key('2'))).toEqual({ kind: 'tool', tool: 'pencil' });
    expect(resolveShortcut(key('F', { shiftKey: true }))).toBeNull(); // Shift+F is some other combination
    expect(resolveShortcut(key('f'))).toEqual({ kind: 'tool', tool: 'frame' });
  });

  it('commands need Ctrl or Cmd; Shift selects the second meaning; Alt cancels everything', () => {
    expect(resolveShortcut(key('z', { ctrlKey: true }))).toEqual({ kind: 'command', command: 'undo' });
    expect(resolveShortcut(key('z', { metaKey: true }))).toEqual({ kind: 'command', command: 'undo' });
    expect(resolveShortcut(key('Z', { ctrlKey: true, shiftKey: true }))).toEqual({ kind: 'command', command: 'redo' });
    expect(resolveShortcut(key('y', { ctrlKey: true }))).toEqual({ kind: 'command', command: 'redo' });
    expect(resolveShortcut(key('g', { ctrlKey: true }))).toEqual({ kind: 'command', command: 'group' });
    expect(resolveShortcut(key('g', { ctrlKey: true, shiftKey: true }))).toEqual({ kind: 'command', command: 'ungroup' });
    expect(resolveShortcut(key('d', { ctrlKey: true }))).toEqual({ kind: 'command', command: 'clone' });
    expect(resolveShortcut(key('z', { ctrlKey: true, altKey: true }))).toBeNull();
    expect(resolveShortcut(key('z'))).toBeNull();
    expect(resolveShortcut(key('y', { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(resolveShortcut(key('q', { ctrlKey: true }))).toBeNull();
  });

  it('? opens the help (with Shift); Delete, Backspace and Escape are commands; unknown keys and prototype names resolve to nothing', () => {
    expect(resolveShortcut(key('?', { shiftKey: true }))).toEqual({ kind: 'command', command: 'help' });
    expect(resolveShortcut(key('Delete'))).toEqual({ kind: 'command', command: 'delete' });
    expect(resolveShortcut(key('Escape'))).toEqual({ kind: 'command', command: 'escape' });
    expect(resolveShortcut(key('constructor'))).toBeNull();
    expect(resolveShortcut(key('__proto__'))).toBeNull();
    expect(resolveShortcut(key('F5'))).toBeNull();
  });

  it('the help lists every binding of the table', () => {
    const listed = new Set(SHORTCUT_ROWS.map((r) => JSON.stringify(r.action)));
    for (const a of Object.values(PLAIN_KEYS)) expect(listed.has(JSON.stringify(a))).toBe(true);
    for (const row of Object.values(MOD_KEYS)) {
      for (const command of [row.plain, row.shift]) if (command !== undefined) expect(listed.has(JSON.stringify({ kind: 'command', command }))).toBe(true);
    }
  });
});
