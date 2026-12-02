import { describe, expect, it, vi } from 'vitest';

import { isFullscreenSupported, subscribeFullscreen, toggleFullscreen } from './fullscreen';

describe('fullscreen', () => {
  it('is unsupported without the API', async () => {
    const el = {} as HTMLElement;
    expect(isFullscreenSupported(el)).toBe(false);
    expect(await toggleFullscreen(el, document)).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('is unsupported where the document forbids fullscreen (iframe without allow="fullscreen")', async () => {
    const el = { requestFullscreen: vi.fn(() => Promise.resolve()) } as unknown as HTMLElement;
    const forbidden = { fullscreenEnabled: false } as unknown as Document;
    expect(isFullscreenSupported(el, forbidden)).toBe(false);
    expect(await toggleFullscreen(el, forbidden)).toEqual({ ok: false, reason: 'unsupported' });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy
    expect(el.requestFullscreen).not.toHaveBeenCalled();
    // an unknown flag (older engines) or true keeps the control; the iOS video player is not affected
    expect(isFullscreenSupported(el, {} as Document)).toBe(true);
    expect(isFullscreenSupported(el, { fullscreenEnabled: true } as unknown as Document)).toBe(true);
    const video = { webkitEnterFullscreen: vi.fn() } as unknown as HTMLElement;
    expect(isFullscreenSupported(video, forbidden)).toBe(true);
  });

  it('enters, exits and maps rejections', async () => {
    const el = { requestFullscreen: vi.fn(() => Promise.resolve()) } as unknown as HTMLElement;
    const doc = { fullscreenElement: null, exitFullscreen: vi.fn(() => Promise.resolve()) } as unknown as Document;
    expect(await toggleFullscreen(el, doc)).toEqual({ ok: true, active: true });
    (doc as unknown as { fullscreenElement: unknown }).fullscreenElement = el;
    expect(await toggleFullscreen(el, doc)).toEqual({ ok: true, active: false });
    const bad = { requestFullscreen: () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) } as unknown as HTMLElement;
    expect(await toggleFullscreen(bad, { fullscreenElement: null } as unknown as Document)).toEqual({ ok: false, reason: 'denied' });
  });

  it('uses the WebKit video fallback', async () => {
    const enter = vi.fn();
    const el = { webkitEnterFullscreen: enter } as unknown as HTMLElement;
    expect(await toggleFullscreen(el, { fullscreenElement: null } as unknown as Document)).toEqual({ ok: true, active: true });
    expect(enter).toHaveBeenCalled();
  });

  it('removes its listeners', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const off = subscribeFullscreen(() => undefined);
    off();
    expect(add.mock.calls.filter((c) => typeof c[0] === "string" && c[0].includes("fullscreenchange"))).toHaveLength(2);
    expect(remove.mock.calls.filter((c) => typeof c[0] === "string" && c[0].includes("fullscreenchange"))).toHaveLength(2);
  });
});
