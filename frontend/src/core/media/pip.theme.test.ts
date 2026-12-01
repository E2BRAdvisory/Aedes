import { describe, expect, it, vi } from 'vitest';

import { DocumentPip } from './pip';

class FakePipWindow {
  document = document.implementation.createHTMLDocument('pip');
  private handlers = new Set<() => void>();
  addEventListener(_t: string, h: () => void): void {
    this.handlers.add(h);
  }
  removeEventListener(_t: string, h: () => void): void {
    this.handlers.delete(h);
  }
  close(): void {}
  userClose(): void {
    for (const h of [...this.handlers]) h();
  }
}

function setup(followTheme?: (root: HTMLElement) => () => void) {
  const pipWin = new FakePipWindow();
  const win = { document, location: window.location, documentPictureInPicture: { requestWindow: () => Promise.resolve(pipWin) } } as unknown as Window;
  const pip = new DocumentPip({ win, embedded: () => false, ...(followTheme === undefined ? {} : { followTheme }) });
  return { pip, pipWin };
}

describe('DocumentPip theme', () => {
  it('hands the root of the floating window to followTheme and stops following when the window closes', async () => {
    const stop = vi.fn();
    const follow = vi.fn(() => stop);
    const { pip, pipWin } = setup(follow);
    await pip.open();
    expect(follow).toHaveBeenCalledTimes(1);
    expect(follow).toHaveBeenCalledWith(pipWin.document.documentElement);
    pip.close();
    expect(stop).toHaveBeenCalledTimes(1);
    pip.close();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops following when the user closes the window itself, and again for the next window', async () => {
    const stop = vi.fn();
    const { pip, pipWin } = setup(() => stop);
    await pip.open();
    pipWin.userClose();
    expect(stop).toHaveBeenCalledTimes(1);
    await pip.open();
    pip.dispose();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('without followTheme copies data-theme once (as before)', async () => {
    document.documentElement.setAttribute('data-theme', 'light');
    const { pip, pipWin } = setup();
    await pip.open();
    expect(pipWin.document.documentElement.getAttribute('data-theme')).toBe('light');
    document.documentElement.removeAttribute('data-theme');
  });
});
