import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { disposeEditorSession } from '../../app/services';
import { resetI18n } from '../../i18n';
import { resetModerationState, seedRoom } from '../moderation/testing';
import { EditorPanel } from './index';

afterEach(() => {
  cleanup();
  disposeEditorSession();
  resetI18n();
});

describe('EditorPanel (lazy)', () => {
  it('shows a status while the chunk and the session load, then the editor', async () => {
    resetModerationState();
    seedRoom('host', []);
    await import('./Editor'); // the lazy chunk is resolved before the clock of the assertions starts
    render(<EditorPanel />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(await screen.findByRole('toolbar', { name: 'Text formatting' }, { timeout: 10_000 })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Shared document' }, { timeout: 10_000 })).toBeTruthy();
  }, 30_000);
});
