import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { AIMessageBubble, type AIMessageBubbleProps } from './AIMessageBubble';

afterEach(() => {
  cleanup();
  resetI18n();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const bubble = (over: Partial<AIMessageBubbleProps> = {}) =>
  render(<AIMessageBubble id="b1" role="assistant" text="hello" status="done" {...over} />);

describe('AIMessageBubble: the answer is untrusted Markdown', () => {
  const hostile = '**bold** <img src="https://evil.test/x.png" onerror="alert(1)"> <script>alert(1)</script> ![pixel](https://evil.test/p.png) [site](https://example.com) [bad](javascript:alert(1))';

  it('renders sanitised Markdown: no fetched image, no script, no raw HTML, links open safely and a javascript: link is only text', async () => {
    const { container } = bubble({ text: hostile });
    await waitFor(() => { expect(container.querySelector('strong')?.textContent).toBe('bold'); });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.innerHTML).not.toContain('onerror');
    // P5-T02: a Markdown image is shown as a link (never fetched): nothing in the answer loads a resource by itself
    expect(container.querySelector('[src]')).toBeNull();
    expect(container.innerHTML).not.toContain('src="https://evil.test');
    const link = screen.getByRole('link', { name: 'site' });
    expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.queryByRole('link', { name: 'bad' })).toBeNull();
  });

  it('shows what a person asked as plain text, never as markup', () => {
    const { container } = bubble({ role: 'user', text: '<b>not bold</b> **nor this**', author: 'Ada' });
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText('<b>not bold</b> **nor this**')).toBeTruthy();
    expect(screen.getByText('Ada')).toBeTruthy();
  });
});

describe('AIMessageBubble: provenance and states', () => {
  it('labels an answer that came through the room with the model and "Shared with the room"', () => {
    bubble({ provenance: 'Local Ollama · qwen', broadcast: true });
    expect(screen.getByText('Local Ollama · qwen')).toBeTruthy();
    expect(screen.getByText('Shared with the room')).toBeTruthy();
    expect(screen.getByText('Assistant')).toBeTruthy();
  });

  it('while it streams: a busy bubble with a typing line, not a live region, and no actions', () => {
    const { container } = bubble({ status: 'streaming', text: 'par' });
    const article = container.querySelector('article');
    expect(article?.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('The assistant is answering…')).toBeTruthy();
    expect(container.querySelector('[aria-live]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('an error is an alert with the registry text and a retry countdown that runs down', () => {
    vi.useFakeTimers();
    bubble({ status: 'error', text: '', errorCode: 'rate.limited', retryAfterSeconds: 3 });
    expect(screen.getByRole('alert').textContent).toContain('Try again in 3 s');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('alert').textContent).toContain('Try again in 2 s');
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByRole('alert').textContent).not.toContain('Try again');
  });

  it('a stopped answer says so', () => {
    bubble({ status: 'cancelled', text: 'part' });
    expect(screen.getByText('Stopped')).toBeTruthy();
  });

  it('copies the answer and offers "Share answer to room" only when the participant may', async () => {
    const onShare = vi.fn();
    const user = userEvent.setup(); // installs its own clipboard
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    bubble({ text: 'the answer', onShare });
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('the answer');
    await user.click(screen.getByRole('button', { name: 'Share answer to room' }));
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('has no share button without a handler', () => {
    bubble({ text: 'x' });
    expect(screen.queryByRole('button', { name: 'Share answer to room' })).toBeNull();
  });
});
