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

/**
 * Controls that a component of their own draws (not the dock table): where each is mounted. `use` must appear (as JSX or as a call) in `site`,
 * a file outside the feature folder that defines the symbol.
 */
const MOUNTED: ReadonlyArray<{ control: string; use: RegExp; site: string }> = [
  { control: 'snapshot (room button)', use: /<SnapshotAction[\s/>]/, site: 'app/routes/Room.tsx' },
  { control: 'snapshot, fullscreen and pip (tile menu)', use: /\buseTileMediaMenuItems\(/, site: 'app/routes/Room.tsx' },
  { control: 'fullscreen', use: /<FullscreenAction[\s/>]/, site: 'app/routes/Room.tsx' },
  { control: 'pip (Document PiP button)', use: /<DocumentPipButton[\s/>]/, site: 'app/routes/Room.tsx' },
  { control: 'pip (Document PiP compact view)', use: /<DocumentPipPortal[\s>]/, site: 'app/routes/Room.tsx' },
  { control: 'snapshot and pip (More menu of a narrow screen)', use: /\buseRoomSnapshot\(\)[\s\S]*\buseDocumentPip\(\)/, site: 'app/routes/Room.tsx' },
  { control: 'wake lock (More menu, audio-only policy)', use: /\buseWakeLockMoreSlot\(/, site: 'app/routes/Room.tsx' },
  { control: 'emoji', use: /<RoomEmoji[\s/>]/, site: 'app/routes/Room.tsx' },
  { control: 'annotate (tile menu)', use: /\buseAnnotateTileMenuItems\(/, site: 'app/routes/Room.tsx' },
  { control: 'shortcuts (settings tab)', use: /<Shortcuts[\s/>]/, site: 'features/settings/SettingsDialog.tsx' },
];

describe('button flags wiring', () => {
  it.each(MOUNTED)('$control is mounted at $site', ({ use, site }) => {
    expect(readFileSync(path.join(SRC, site), 'utf8')).toMatch(use);
  });

  it('the media actions of the room are rendered by the room page, not only defined in features/spatium', () => {
    const outside = sources(SRC).filter((file) => !file.includes(`${path.sep}features${path.sep}spatium${path.sep}`));
    for (const symbol of ['SnapshotAction', 'FullscreenAction', 'DocumentPipButton', 'DocumentPipPortal', 'useTileMediaMenuItems']) {
      const mount = new RegExp(`<${symbol}[\\s/>]|\\b${symbol}\\(`);
      expect(outside.some((file) => mount.test(readFileSync(file, 'utf8'))), symbol).toBe(true);
    }
  });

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
   * must shrink (the test fails until it does); the follow-up work is chat (P5-T01), whiteboard, captions and the settings inside the tabs (the tabs obey `settingsTab.*`).
   * A flag counts as wired only when its control is mounted: the next test proves that for the controls that live in a component of their own
   * (their mounting site is outside the feature that defines them), so this list cannot hide a flag whose control nobody renders.
   */
  it('lists the flags that nothing obeys yet', () => {
    expect(unwiredFlags()).toEqual([
      'chat.attach',
      'caption.language', 'caption.position', 'caption.maximize', 'caption.save', 'caption.engine',
      'settings.noise_suppression', 'settings.virtual_background',
      'whiteboard.draw', 'whiteboard.shapes', 'whiteboard.text', 'whiteboard.image', 'whiteboard.undo_redo', 'whiteboard.import', 'whiteboard.export',
    ]);
  });
});
