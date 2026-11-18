import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeStream, installMediaStubs } from '../spatium/testing';
import { Preview } from './Preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let stubs: ReturnType<typeof installMediaStubs> | null = null;
afterEach(() => {
  cleanup();
  stubs?.restore();
  stubs = null;
});

describe('Preview', () => {
  it('shows the fallback while there is no stream', () => {
    stubs = installMediaStubs();
    render(<Preview stream={null} label="Preview" fallback={<span>initials</span>} />);
    expect(screen.getByText('initials')).toBeTruthy();
    expect(screen.queryByLabelText('Preview')).toBeNull();
  });

  it('attaches the stream muted and detaches it on unmount without stopping a track', () => {
    stubs = installMediaStubs();
    const stream = fakeStream('s');
    const { unmount } = render(<Preview stream={stream} label="Preview" fallback={null} />);
    const video = screen.getByLabelText<HTMLVideoElement>('Preview');
    expect(video.srcObject).toBe(stream);
    expect(video.muted).toBe(true);
    expect(stubs.playSpy).toHaveBeenCalledTimes(1);
    unmount();
    expect(video.srcObject).toBeNull();
    expect(stream.stopSpy).not.toHaveBeenCalled();
  });

  it('swapping streams detaches the old one first', () => {
    stubs = installMediaStubs();
    const a = fakeStream('a');
    const b = fakeStream('b');
    const { rerender } = render(<Preview stream={a} label="Preview" fallback={null} />);
    const video = screen.getByLabelText<HTMLVideoElement>('Preview');
    rerender(<Preview stream={b} label="Preview" fallback={null} />);
    expect(video.srcObject).toBe(b);
    rerender(<Preview stream={null} label="Preview" fallback={null} />);
    expect(a.stopSpy).not.toHaveBeenCalled();
    expect(b.stopSpy).not.toHaveBeenCalled();
  });

  it('a refused play() (autoplay policy, aborted load) is not an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    stubs = installMediaStubs(() => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })));
    render(<Preview stream={fakeStream('s')} label="Preview" fallback={null} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Preview')).toBeTruthy();
  });
});
