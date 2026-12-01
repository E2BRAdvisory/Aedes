// P5-T27: the notice of a room framed by a page that withholds the camera and/or the microphone.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { embed, type EmbedMediaFeature } from '../services';
import { EmbedNotice } from './EmbedNotice';

function situation(framed: boolean, blocked: EmbedMediaFeature[]): void {
  vi.spyOn(embed, 'isFramed').mockReturnValue(framed);
  vi.spyOn(embed, 'blockedMedia').mockReturnValue(blocked);
}

afterEach(() => {
  cleanup();
  resetI18n();
});

describe('EmbedNotice', () => {
  it('says which capture the embedding page blocks, and that the participant can still listen and chat', () => {
    situation(true, ['camera', 'microphone']);
    render(<EmbedNotice />);
    expect(screen.getByRole('status').textContent).toContain('blocks the camera and the microphone');
    expect(screen.getByRole('status').textContent).toContain('listen and chat');
  });

  it.each([
    [['camera'] as EmbedMediaFeature[], 'blocks the camera. You can still use the microphone'],
    [['microphone'] as EmbedMediaFeature[], 'blocks the microphone. You can still use the camera'],
  ])('%j', (blocked, text) => {
    situation(true, blocked);
    render(<EmbedNotice />);
    expect(screen.getByRole('status').textContent).toContain(text);
  });

  it('renders nothing outside a frame, nor when nothing is blocked', () => {
    situation(false, ['camera', 'microphone']);
    const a = render(<EmbedNotice />);
    expect(a.container.textContent).toBe('');
    a.unmount();
    situation(true, []);
    const b = render(<EmbedNotice />);
    expect(b.container.textContent).toBe('');
  });

  it('is dismissible with the keyboard, and stays dismissed', async () => {
    situation(true, ['camera']);
    const user = userEvent.setup();
    const view = render(<EmbedNotice />);
    await user.tab();
    expect(document.activeElement?.textContent).toBe('Dismiss');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('status')).toBeNull();
    view.rerender(<EmbedNotice />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
