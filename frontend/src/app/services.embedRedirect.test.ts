// W15 integration (P5-T27 ↔ fix/W15-embed): the redirect bridge uses the embedOrigins of GET /brand as its allow-list.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadBrand } from './brand';
import { embed } from './services';

const ok = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

/** A page framed by `ancestor`: the browser reports that origin, the parent records what it is sent. */
function framedWindow(ancestor: string) {
  const parent = { postMessage: vi.fn() };
  const win = {
    parent,
    location: { ancestorOrigins: [ancestor], assign: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  return { win: win as unknown as Window, parent };
}

afterEach(async () => {
  await loadBrand({ fetch: ok({ message: false }), storage: null });
});

describe('embed.redirect and the embedOrigins of /brand', () => {
  it('posts to a parent the server lists', async () => {
    await loadBrand({ fetch: ok({ message: { embedOrigins: ['https://host.test'] } }), storage: null });
    const { win, parent } = framedWindow('https://host.test');
    const navigate = vi.fn();
    await expect(embed.redirect('https://bye.test/', { win, navigate, timeoutMs: 5 })).resolves.toBe('navigated');
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: 'https://bye.test/' }), 'https://host.test');
  });

  it('never posts to a parent the server does not list: the page navigates by itself', async () => {
    await loadBrand({ fetch: ok({ message: { embedOrigins: ['https://host.test'] } }), storage: null });
    const { win, parent } = framedWindow('https://evil.test');
    const navigate = vi.fn();
    await expect(embed.redirect('https://bye.test/', { win, navigate, timeoutMs: 5 })).resolves.toBe('navigated');
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('https://bye.test/');
  });

  it('without a list from the server the origin the browser reports is used', async () => {
    const { win, parent } = framedWindow('https://any.test');
    await embed.redirect('https://bye.test/', { win, navigate: vi.fn(), timeoutMs: 5 });
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'https://any.test');
  });
});
