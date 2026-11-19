import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { disposeEditorSession, loadEditorSession } from '../../app/services';
import { resetI18n } from '../../i18n';
import { other, resetModerationState, seedRoom } from '../moderation/testing';
import { LeaveSavePrompt, needsSavePrompt } from './leave';

beforeEach(resetModerationState);
afterEach(() => {
  cleanup();
  disposeEditorSession();
  resetI18n();
  vi.restoreAllMocks();
});

async function writeDoc(text: string): Promise<void> {
  const s = await loadEditorSession();
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  p.insert(0, [t]);
  t.insert(0, text);
  s.fragment.push([p]);
}

describe('last leaver (OQ-7)', () => {
  it('prompts only when alone in the room with a non-empty document', async () => {
    seedRoom('host', []);
    expect(needsSavePrompt()).toBe(false); // no session yet
    await loadEditorSession();
    expect(needsSavePrompt()).toBe(false); // empty document
    await writeDoc('notes');
    expect(needsSavePrompt()).toBe(true);
    // people in the room who never opened the editor hold no copy: still asked
    seedRoom('host', [other('p1', 'guest')]);
    expect(needsSavePrompt()).toBe(true);
    // somebody whose editor runs (its awareness reaches us) keeps the document
    const s = (await loadEditorSession()) as unknown as { awareness: { applyRemote?: never } };
    expect(s).toBeDefined();
    const session = await loadEditorSession();
    session.awareness.getStates().set(777, { user: { name: 'p1', color: 'x' } });
    expect(needsSavePrompt()).toBe(false);
    session.awareness.getStates().delete(777);
    expect(needsSavePrompt()).toBe(true);
  });

  it('offers HTML, Markdown, leave without saving and stay; each action does exactly that', async () => {
    seedRoom('host', []);
    await writeDoc('keep *me*');
    const names: string[] = [];
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob | MediaSource) => {
      blobs.push(b as Blob);
      return 'blob:x';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const onContinue = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(<LeaveSavePrompt open onContinue={onContinue} onCancel={onCancel} />);
    expect(screen.getByRole('alertdialog', { name: 'Save the shared document?' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save as Markdown and leave' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(names[0]).toMatch(/\.md$/);
    expect(await blobs[0]?.text()).toContain('keep \\*me\\*');
    await user.click(screen.getByRole('button', { name: 'Save as HTML and leave' }));
    expect(names[1]).toMatch(/\.html$/);
    expect(onContinue).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Leave without saving' }));
    expect(names).toHaveLength(2);
    expect(onContinue).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole('button', { name: 'Stay in the room' }));
    expect(onCancel).toHaveBeenCalled();
    act(() => undefined);
  });
});
