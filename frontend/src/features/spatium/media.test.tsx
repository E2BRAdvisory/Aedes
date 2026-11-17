import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MediaUnlockContext, useAttachStream, type MediaUnlockRegistry } from './media';
import { fakeStream, installMediaStubs } from './testing';

let stubs: ReturnType<typeof installMediaStubs>;
beforeEach(() => {
  stubs = installMediaStubs();
});
afterEach(() => {
  cleanup();
  stubs.restore();
});

function Probe({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useAttachStream(ref, stream);
  return <video ref={ref} data-testid="v" />;
}

describe('useAttachStream', () => {
  it('assigns srcObject, calls play() after it, and releases srcObject on unmount without stopping tracks', () => {
    const order: string[] = [];
    stubs.playSpy.mockImplementation(function (this: HTMLMediaElement) {
      order.push(this.srcObject ? 'play-with-source' : 'play-without-source');
      return Promise.resolve();
    });
    const play = stubs.playSpy;
    const stream = fakeStream();
    const { getByTestId, unmount } = render(<Probe stream={stream} />);
    const video = getByTestId('v') as HTMLVideoElement;
    expect(video.srcObject).toBe(stream);
    expect(play).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['play-with-source']);
    unmount();
    expect(video.srcObject).toBeNull();
    expect(stream.stopSpy).not.toHaveBeenCalled();
  });

  it('clears the element when the stream goes away and re-attaches a new one', () => {
    stubs.playSpy.mockResolvedValue(undefined);
    const a = fakeStream();
    const b = fakeStream();
    const { getByTestId, rerender } = render(<Probe stream={a} />);
    const video = getByTestId('v') as HTMLVideoElement;
    rerender(<Probe stream={null} />);
    expect(video.srcObject).toBeNull();
    rerender(<Probe stream={b} />);
    expect(video.srcObject).toBe(b);
    expect(a.stopSpy).not.toHaveBeenCalled();
  });

  it('registers an autoplay-blocked element with the unlock registry and forgets it on unmount', async () => {
    const forget = vi.fn();
    const registry: MediaUnlockRegistry = { register: vi.fn(() => forget) };
    stubs.playSpy.mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));
    const { getByTestId, unmount } = render(
      <MediaUnlockContext.Provider value={registry}>
        <Probe stream={fakeStream()} />
      </MediaUnlockContext.Provider>,
    );
    await vi.waitFor(() => {
      expect(registry.register).toHaveBeenCalledWith(getByTestId('v'));
    });
    unmount();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it('swallows other play() rejections (AbortError) and survives a missing registry', async () => {
    stubs.playSpy.mockRejectedValue(new DOMException('interrupted', 'AbortError'));
    const registry: MediaUnlockRegistry = { register: vi.fn(() => () => undefined) };
    render(
      <MediaUnlockContext.Provider value={registry}>
        <Probe stream={fakeStream()} />
      </MediaUnlockContext.Provider>,
    );
    render(<Probe stream={fakeStream()} />);
    stubs.playSpy.mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));
    render(<Probe stream={fakeStream()} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(registry.register).not.toHaveBeenCalled();
  });

  it('does not register an element that was already unmounted when play() rejected', async () => {
    const registry: MediaUnlockRegistry = { register: vi.fn(() => () => undefined) };
    let reject: (e: unknown) => void = () => undefined;
    stubs.playSpy.mockReturnValue(new Promise<void>((_, rej) => (reject = rej)));
    const { unmount } = render(
      <MediaUnlockContext.Provider value={registry}>
        <Probe stream={fakeStream()} />
      </MediaUnlockContext.Provider>,
    );
    unmount();
    reject(new DOMException('blocked', 'NotAllowedError'));
    await new Promise((r) => setTimeout(r, 0));
    expect(registry.register).not.toHaveBeenCalled();
  });
});
