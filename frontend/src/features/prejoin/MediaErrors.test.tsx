import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MediaErrors, type MediaIssue } from './MediaErrors';

afterEach(cleanup);

const issue = (over: Partial<MediaIssue>): MediaIssue => ({ source: 'audio', code: 'media.denied', message: 'Denied (fallback).', level: 'error', ...over });

describe('MediaErrors', () => {
  it('renders nothing without issues', () => {
    const { container } = render(<MediaErrors issues={[]} onRetry={vi.fn()} />);
    expect(container.textContent).toBe('');
  });

  it('explains a denied permission and still points at joining without the device', () => {
    render(<MediaErrors issues={[issue({})]} onRetry={vi.fn()} />);
    const item = screen.getByRole('status');
    expect(item.textContent).toContain('Microphone');
    expect(item.textContent).toContain("Allow access in your browser's site settings");
    expect(item.textContent).toContain('join with the camera and microphone off');
  });

  it('offers a retry per device', async () => {
    const onRetry = vi.fn();
    render(<MediaErrors issues={[issue({}), issue({ source: 'video', code: 'media.busy' })]} onRetry={onRetry} />);
    await userEvent.click(screen.getByRole('button', { name: 'Try camera again' }));
    expect(onRetry).toHaveBeenCalledWith('video');
    await userEvent.click(screen.getByRole('button', { name: 'Try microphone again' }));
    expect(onRetry).toHaveBeenCalledWith('audio');
    expect(screen.getByText(/Close the other application/)).toBeTruthy();
  });

  it('renders a message as text, never as markup', () => {
    render(<MediaErrors issues={[issue({ code: 'media.custom', message: '<img src=x onerror=alert(1)>' })]} onRetry={vi.fn()} />);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
