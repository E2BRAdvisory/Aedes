import { describe, expect, it, vi } from 'vitest';

import { downloadBlob, snapshotFileName, snapshotRoom, snapshotSize, snapshotVideo } from './snapshot';

function vid(w: number, h: number, readyState = 4): HTMLVideoElement {
  return { videoWidth: w, videoHeight: h, readyState } as unknown as HTMLVideoElement;
}
function canvasFactory(opts: { blob?: Blob | null; throwOnDraw?: string } = {}) {
  const draw = vi.fn(() => {
    if (opts.throwOnDraw) throw Object.assign(new Error('x'), { name: opts.throwOnDraw });
  });
  const created: { width: number; height: number }[] = [];
  const createCanvas = (width: number, height: number) => {
    created.push({ width, height });
    return {
      getContext: () => ({ drawImage: draw }),
      toBlob: (cb: (b: Blob | null) => void) => {
        cb(opts.blob === undefined ? new Blob(['x'], { type: 'image/png' }) : opts.blob);
      },
    } as unknown as HTMLCanvasElement;
  };
  return { createCanvas, draw, created };
}

describe('snapshot', () => {
  it('caps the size', () => {
    expect(snapshotSize(8192, 4096)).toEqual({ width: 4096, height: 2048 });
    expect(snapshotSize(640, 360)).toEqual({ width: 640, height: 360 });
  });

  it('refuses a video without frames', async () => {
    expect(await snapshotVideo(vid(0, 0))).toEqual({ ok: false, reason: 'no-frame' });
    expect(await snapshotVideo(vid(640, 360, 1))).toEqual({ ok: false, reason: 'no-frame' });
    expect(await snapshotVideo(null)).toEqual({ ok: false, reason: 'no-frame' });
  });

  it('draws at intrinsic size and returns a PNG blob', async () => {
    const f = canvasFactory();
    const r = await snapshotVideo(vid(640, 360), f);
    expect(r.ok).toBe(true);
    expect(f.created[0]).toEqual({ width: 640, height: 360 });
  });

  it('reports a tainted canvas', async () => {
    const f = canvasFactory({ throwOnDraw: 'SecurityError' });
    expect(await snapshotVideo(vid(640, 360), f)).toEqual({ ok: false, reason: 'tainted' });
  });

  it('composes the room from videos with frames only', async () => {
    const f = canvasFactory();
    const r = await snapshotRoom([vid(640, 360), vid(0, 0), vid(1280, 720), vid(640, 480)], f);
    expect(r.ok).toBe(true);
    expect(f.draw).toHaveBeenCalledTimes(3);
    expect(f.created[0]).toEqual({ width: 2 * 960, height: 2 * 540 });
    expect(await snapshotRoom([vid(0, 0)], f)).toEqual({ ok: false, reason: 'no-frame' });
  });

  it('caps the room canvas', async () => {
    const f = canvasFactory();
    const many = Array.from({ length: 25 }, () => vid(640, 360));
    await snapshotRoom(many, f);
    const c = f.created[0];
    expect(Math.max(c?.width ?? 0, c?.height ?? 0)).toBeLessThanOrEqual(4096);
  });

  it('sanitises the file name', () => {
    const name = snapshotFileName('../Sala Né/x?', 'tile', new Date(2026, 0, 2, 3, 4, 5));
    expect(name).toBe('sala-n-x-tile-20260102-030405.png');
    expect(snapshotFileName(null, '', new Date(2026, 0, 2, 3, 4, 5))).toBe('aedes-snapshot-20260102-030405.png');
  });

  it('downloads and revokes the object URL', () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    downloadBlob(new Blob(['x']), 'a.png');
    expect(click).toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:x');
    expect(document.querySelector('a[download]')).toBeNull();
    click.mockRestore();
    vi.useRealTimers();
  });
});
