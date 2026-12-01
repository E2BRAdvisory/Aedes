// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { BUTTON_FLAGS, BUTTON_GROUPS, COMPONENT_FLAGS, CONTROL_FLAGS, unwiredFlags } from './features';

const SRC = fileURLToPath(new URL('../', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) && !name.endsWith('testing.ts') ? [full] : [];
  });
}

describe('button flags wiring', () => {
  it('COMPONENT_FLAGS is exactly what components read with useButtonFlag', () => {
    const found = new Set<string>();
    for (const file of sources(SRC)) {
      if (file.endsWith(path.join('app', 'features.ts'))) continue;
      for (const m of readFileSync(file, 'utf8').matchAll(/useButtonFlag\(\s*'([a-z]+)'\s*,\s*'([a-z_]+)'\s*\)/g)) found.add(`${m[1] ?? ''}.${m[2] ?? ''}`);
    }
    expect([...found].sort()).toEqual([...COMPONENT_FLAGS].sort());
  });

  it('every control id of the table is a flag of the catalogue', () => {
    const all = new Set(BUTTON_GROUPS.flatMap((g) => BUTTON_FLAGS[g].map((f) => `${g}.${f}`)));
    for (const [id, [group, flag]] of Object.entries(CONTROL_FLAGS)) expect(all.has(`${group}.${flag}`), id).toBe(true);
  });

  /**
   * THE DEBT, on purpose in plain sight: flags that the operator can set and that no control obeys yet. When a flag gets wired this list
   * must shrink (the test fails until it does); the follow-up work is chat (P5-T01), whiteboard, captions, @ai and the settings tabs (P5-T22).
   * A flag of the table whose control is not mounted in the room yet (local.snapshot, main.fullscreen, main.pip, main.emoji, main.annotate
   * voice id, settings.shortcuts) is counted as wired here: it takes effect when the control is mounted.
   */
  it('lists the flags that nothing obeys yet', () => {
    expect(unwiredFlags()).toEqual([
      'chat.emoji', 'chat.gif', 'chat.markdown', 'chat.translate', 'chat.attach', 'chat.export', 'chat.clear', 'chat.private', 'chat.reactions', 'chat.edit_delete', 'chat.share_video',
      'caption.language', 'caption.position', 'caption.maximize', 'caption.save', 'caption.engine',
      'settings.room', 'settings.recording', 'settings.video', 'settings.audio', 'settings.video_share', 'settings.profile', 'settings.connectivity', 'settings.network', 'settings.layout', 'settings.languages', 'settings.about', 'settings.noise_suppression', 'settings.virtual_background',
      'whiteboard.draw', 'whiteboard.shapes', 'whiteboard.text', 'whiteboard.image', 'whiteboard.undo_redo', 'whiteboard.import', 'whiteboard.export',
      'ai.chat', 'ai.summary', 'ai.broadcast',
    ]);
  });
});
