import { describe, expect, it, vi } from 'vitest';

import { DocumentPip, isEmbeddedPage, isVideoPipSupported, toggleVideoPip } from './pip';

function video(over: Record<string, unknown> = {}): HTMLVideoElement {
  const { videoWidth, ...rest } = over;
  const v = document.createElement('video');
  Object.defineProperty(v, 'videoWidth', { value: videoWidth ?? 640, configurable: true });
  Object.defineProperty(v, 'videoHeight', { value: 360, configurable: true });
  Object.assign(v, rest);
  return v;
}
function docWith(over: Record<string, unknown>): Document {
  return Object.assign(Object.create(document) as Document, over);
}

describe('video pip', () => {
  it('is unsupported without the API', async () => {
    const v = video();
    expect(isVideoPipSupported(v, docWith({ pictureInPictureEnabled: false }))).toBe(false);
    expect(await toggleVideoPip(v, docWith({ pictureInPictureEnabled: false }))).toEqual({ ok: false, reason: 'unsupported' });
    expect(await toggleVideoPip(null)).toEqual({ ok: false, reason: 'no-video' });
  });

  it('requests PiP and restores disablePictureInPicture', async () => {
    const request = vi.fn(() => Promise.resolve({}));
    const v = video({ requestPictureInPicture: request, disablePictureInPicture: true });
    const result = await toggleVideoPip(v, docWith({ pictureInPictureEnabled: true }));
    expect(result).toEqual({ ok: true, active: true });
    expect(request).toHaveBeenCalled();
    expect(v.disablePictureInPicture).toBe(true);
  });

  it('exits when already active', async () => {
    const v = video({ requestPictureInPicture: vi.fn() });
    const exit = vi.fn(() => Promise.resolve());
    const d = docWith({ pictureInPictureEnabled: true, pictureInPictureElement: v, exitPictureInPicture: exit });
    expect(await toggleVideoPip(v, d)).toEqual({ ok: true, active: false });
    expect(exit).toHaveBeenCalled();
  });

  it('maps rejections and a video without frames', async () => {
    const d = docWith({ pictureInPictureEnabled: true });
    const denied = video({ requestPictureInPicture: () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) });
    expect(await toggleVideoPip(denied, d)).toEqual({ ok: false, reason: 'denied' });
    const invalid = video({ requestPictureInPicture: () => Promise.reject(Object.assign(new Error('x'), { name: 'InvalidStateError' })) });
    expect(await toggleVideoPip(invalid, d)).toEqual({ ok: false, reason: 'failed' });
    const blank = video({ requestPictureInPicture: vi.fn(), videoWidth: 0 });
    expect(await toggleVideoPip(blank, d)).toEqual({ ok: false, reason: 'no-video' });
  });
});

describe('isEmbeddedPage', () => {
  it('detects frames and cross-origin top', () => {
    expect(isEmbeddedPage({ self: 1, top: 1 } as unknown as Window)).toBe(false);
    expect(isEmbeddedPage({ self: 1, top: 2 } as unknown as Window)).toBe(true);
    const throwing = {
      self: 1,
      get top(): never {
        throw new Error('cross-origin');
      },
    };
    expect(isEmbeddedPage(throwing as unknown as Window)).toBe(true);
  });
});

class FakePipWindow {
  document = document.implementation.createHTMLDocument('pip');
  closed = false;
  private handlers = new Set<() => void>();
  addEventListener(_t: string, h: () => void): void {
    this.handlers.add(h);
  }
  removeEventListener(_t: string, h: () => void): void {
    this.handlers.delete(h);
  }
  get listenerCount(): number {
    return this.handlers.size;
  }
  close(): void {
    this.closed = true;
  }
  userClose(): void {
    for (const h of [...this.handlers]) h();
  }
}

function setup(over: { embedded?: boolean; api?: boolean; reject?: string; defer?: boolean } = {}) {
  const pipWin = new FakePipWindow();
  let resolveWindow: () => void = () => undefined;
  const requestWindow = vi.fn(() => {
    if (over.reject) return Promise.reject(Object.assign(new Error('x'), { name: over.reject }));
    if (over.defer) return new Promise<FakePipWindow>((res) => { resolveWindow = () => { res(pipWin); }; });
    return Promise.resolve(pipWin);
  });
  const win = {
    document,
    location: window.location,
    ...(over.api === false ? {} : { documentPictureInPicture: { requestWindow } }),
  } as unknown as Window;
  const pip = new DocumentPip({ win, embedded: () => over.embedded === true });
  return { pip, pipWin, requestWindow, resolveWindow: () => { resolveWindow(); } };
}

describe('DocumentPip', () => {
  it('is disabled when embedded', async () => {
    const { pip, requestWindow } = setup({ embedded: true });
    expect(pip.isSupported()).toBe(false);
    expect(await pip.open()).toEqual({ ok: false, reason: 'embedded' });
    expect(requestWindow).not.toHaveBeenCalled();
  });

  it('is unsupported without the API', async () => {
    const { pip } = setup({ api: false });
    expect(pip.isSupported()).toBe(false);
    expect(await pip.open()).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('maps a rejected request', async () => {
    const { pip } = setup({ reject: 'NotAllowedError' });
    expect(await pip.open()).toEqual({ ok: false, reason: 'denied' });
    expect(pip.getContainer()).toBeNull();
  });

  it('copies lang and dir of the page into the floating window and follows their changes until it closes', async () => {
    const root = document.documentElement;
    root.setAttribute('lang', 'ar');
    root.setAttribute('dir', 'rtl');
    try {
      const { pip, pipWin } = setup();
      await pip.open();
      const target = pipWin.document.documentElement;
      expect(target.getAttribute('lang')).toBe('ar');
      expect(target.getAttribute('dir')).toBe('rtl');
      // a language switch while the window is open
      root.setAttribute('lang', 'en');
      root.setAttribute('dir', 'ltr');
      await vi.waitFor(() => {
        expect(target.getAttribute('lang')).toBe('en');
        expect(target.getAttribute('dir')).toBe('ltr');
      });
      // closed: nothing follows any more
      pip.close();
      root.setAttribute('lang', 'fr');
      await new Promise((r) => setTimeout(r, 20));
      expect(target.getAttribute('lang')).toBe('en');
    } finally {
      root.removeAttribute('lang');
      root.removeAttribute('dir');
    }
  });

  it('creates its own container and tears down when the user closes the window', async () => {
    const { pip, pipWin } = setup();
    const changes = vi.fn();
    pip.subscribe(changes);
    expect(await pip.open()).toEqual({ ok: true });
    const container = pip.getContainer();
    expect(container?.ownerDocument).toBe(pipWin.document);
    expect(container?.hasAttribute('data-doc-pip')).toBe(true);
    pipWin.userClose();
    expect(pip.isOpen()).toBe(false);
    expect(pip.getContainer()).toBeNull();
    expect(pipWin.listenerCount).toBe(0);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('copies same-origin sheets only', async () => {
    const same = { href: null, cssRules: [{ cssText: 'a{color:red}' }] };
    const cross = {
      href: 'https://cdn.example.org/x.css',
      get cssRules(): never {
        throw new Error('SecurityError');
      },
    };
    Object.defineProperty(document, 'styleSheets', { value: [same, cross], configurable: true });
    const { pip, pipWin } = setup();
    await pip.open();
    delete (document as unknown as Record<string, unknown>).styleSheets;
    expect(pipWin.document.head.querySelectorAll('style')).toHaveLength(1);
  });

  it('close() and dispose() close the window and drop listeners', async () => {
    const { pip, pipWin } = setup();
    const changes = vi.fn();
    pip.subscribe(changes);
    await pip.open();
    pip.dispose();
    expect(pipWin.closed).toBe(true);
    expect(pipWin.listenerCount).toBe(0);
    pip.close();
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('dispose during open closes the late window and reports cancelled', async () => {
    const { pip, pipWin, resolveWindow } = setup({ defer: true });
    const p = pip.open();
    pip.dispose();
    resolveWindow();
    expect(await p).toEqual({ ok: false, reason: 'cancelled' });
    expect(pipWin.closed).toBe(true);
    expect(pip.isOpen()).toBe(false);
    expect(pip.getContainer()).toBeNull();
  });

  it('close during open cancels it', async () => {
    const { pip, pipWin, resolveWindow } = setup({ defer: true });
    const p = pip.open();
    pip.close();
    resolveWindow();
    expect(await p).toEqual({ ok: false, reason: 'cancelled' });
    expect(pipWin.closed).toBe(true);
    expect(pip.isOpen()).toBe(false);
  });

  it('a second open while the first is in flight shares its outcome', async () => {
    const { pip, requestWindow, resolveWindow } = setup({ defer: true });
    const first = pip.open();
    const second = pip.open();
    expect(second).toBe(first);
    resolveWindow();
    expect(await second).toEqual({ ok: true });
    expect(requestWindow).toHaveBeenCalledTimes(1);
  });
});
