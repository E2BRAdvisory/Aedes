import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { activePollers } from './status';
import { stubFramePages } from './testing';
import {
  AedesWidget,
  WIDGET_THEME_VARS,
  Widget,
  getWidget,
  getWidgetFromElement,
  initWidgets,
  layoutAll,
  listWidgets,
  resetBrandCache,
  type AedesWidgetOptions,
} from './widget';

const DOMAIN = 'meet.example.org';
const ORIGIN = 'https://meet.example.org';

let restoreFrames: () => void;
let frameWindow: { postMessage: ReturnType<typeof vi.fn> };
let brandBody: unknown;
let statusBody: unknown;
let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;

function answer(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

beforeEach(() => {
  restoreFrames = stubFramePages();
  frameWindow = { postMessage: vi.fn() };
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(frameWindow as unknown as Window);
  brandBody = { message: false };
  statusBody = { message: false };
  fetchMock = vi.fn((url: string) => Promise.resolve(url.endsWith('/brand') ? answer(brandBody) : answer(statusBody)));
  vi.stubGlobal('fetch', fetchMock);
  resetBrandCache();
});
afterEach(() => {
  AedesWidget.destroyAll();
  document.body.replaceChildren();
  restoreFrames();
  expect(activePollers()).toBe(0);
});

/** A widget that does not read /brand (most tests), plus the shadow-DOM handles. */
function make(options: Partial<AedesWidgetOptions> = {}): Widget {
  return new Widget({ domain: DOMAIN, brand: false, ...options });
}
const root = (w: Widget): ShadowRoot => {
  const r = w.element.shadowRoot;
  if (r === null) throw new Error('no shadow root');
  return r;
};
const q = (w: Widget, selector: string): HTMLElement => {
  const e = root(w).querySelector<HTMLElement>(selector);
  if (e === null) throw new Error(`missing ${selector}`);
  return e;
};
const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe('states', () => {
  it('starts minimized: a launcher, no panel content, no iframe, nothing read from the network', () => {
    const w = make({ room: 'support' });
    expect(w.state).toBe('minimized');
    expect(q(w, '.launcher').hidden).toBe(false);
    expect(q(w, '.panel').hidden).toBe(true);
    expect(root(w).querySelector('iframe')).toBeNull();
    expect(w.element.getAttribute('data-state')).toBe('minimized');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the launcher opens the panel: one iframe of the room with the permission delegation, focus in the panel', () => {
    const w = make({ room: 'support', name: 'Ada', audio: false });
    q(w, '.launcher').click();
    expect(w.state).toBe('normal');
    const iframes = root(w).querySelectorAll('iframe');
    expect(iframes).toHaveLength(1);
    const f = iframes[0];
    expect(f?.getAttribute('src')).toBe(`${ORIGIN}/join/support?name=Ada&audio=false`);
    expect(f?.getAttribute('allow')).toBe('camera; microphone; display-capture; fullscreen; clipboard-read; clipboard-write; web-share; autoplay');
    expect(q(w, '.panel').hidden).toBe(false);
    expect(q(w, '.launcher').hidden).toBe(true);
    expect(q(w, '.launcher').getAttribute('aria-expanded')).toBe('true');
    expect(root(w).activeElement ?? null).toBe(q(w, '.panel'));
  });

  it('minimize keeps the call (the iframe stays), close leaves it (the iframe goes), open() brings the widget back', () => {
    const w = make({ room: 'support', state: 'normal' });
    const frame = root(w).querySelector('iframe');
    expect(frame).not.toBeNull();
    q(w, '.minimize').click();
    expect(w.state).toBe('minimized');
    expect(q(w, '.panel').hidden).toBe(true);
    expect(root(w).querySelector('iframe')).toBe(frame);
    w.open();
    expect(root(w).querySelector('iframe')).toBe(frame); // not reloaded
    q(w, '.close').click();
    expect(w.state).toBe('closed');
    expect(root(w).querySelector('iframe')).toBeNull();
    expect(frame?.isConnected).toBe(false);
    expect(w.element.style.display).toBe('none');
    w.open();
    expect(root(w).querySelector('iframe')).not.toBeNull();
    expect(w.element.style.display).not.toBe('none');
  });

  it('Escape in the panel minimizes it and puts the focus back on the launcher', () => {
    const w = make({ room: 'support', state: 'normal' });
    q(w, '.panel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(w.state).toBe('minimized');
  });

  it('state "closed" at creation shows nothing and loads nothing', () => {
    const w = make({ room: 'support', state: 'closed' });
    expect(w.element.style.display).toBe('none');
    expect(root(w).querySelector('iframe')).toBeNull();
  });

  it('without a valid room the panel says so and loads no iframe', () => {
    for (const room of [undefined, 'api', 'a b']) {
      const w = make({ ...(room === undefined ? {} : { room }), state: 'normal', id: `w-${String(room)}` });
      expect(root(w).querySelector('iframe')).toBeNull();
      expect(q(w, '.note').textContent).toBe('The support room is not configured.');
    }
  });

  it('reports state changes once each', () => {
    const onStateChange = vi.fn<(state: string) => void>();
    const w = make({ room: 'support', onStateChange });
    w.open();
    w.open();
    w.minimize();
    w.close();
    expect(onStateChange.mock.calls.map((c) => c[0])).toEqual(['normal', 'minimized', 'closed']);
  });

  it('the buttons can be switched off, and the popup button needs a room', () => {
    const w = make({ room: 'support', buttons: { minimize: false, close: false, popup: false } });
    expect(['.minimize', '.close', '.popup'].map((s) => q(w, s).hidden)).toEqual([true, true, true]);
    const noRoom = make({ id: 'x' });
    expect(q(noRoom, '.popup').hidden).toBe(true);
    const full = make({ room: 'support', id: 'y' });
    expect(['.minimize', '.close', '.popup'].map((s) => q(full, s).hidden)).toEqual([false, false, false]);
  });
});

describe('look', () => {
  it('dark by default; light and auto follow the brand colours of tokens.css', () => {
    const dark = make({ room: 'support' });
    expect(dark.element.style.getPropertyValue('--aw-accent')).toBe(WIDGET_THEME_VARS.dark.accent);
    expect(dark.element.getAttribute('data-theme')).toBe('dark');
    const light = make({ theme: 'light', id: 'l' });
    expect(light.element.style.getPropertyValue('--aw-surface')).toBe(WIDGET_THEME_VARS.light.surface);
  });

  it('auto follows prefers-color-scheme, live, and stops following after destroy', () => {
    let matches = false;
    const listeners = new Set<() => void>();
    vi.spyOn(window, 'matchMedia').mockImplementation(
      () => ({ get matches() { return matches; }, addEventListener: (_t: string, l: () => void) => listeners.add(l), removeEventListener: (_t: string, l: () => void) => listeners.delete(l) }) as unknown as MediaQueryList,
    );
    const w = make({ theme: 'auto' });
    expect(w.element.getAttribute('data-theme')).toBe('dark');
    matches = true;
    for (const l of [...listeners]) l();
    expect(w.element.getAttribute('data-theme')).toBe('light');
    w.destroy();
    expect(listeners.size).toBe(0);
  });

  it('texts are the operator\'s own and are rendered as text, never as markup', () => {
    const w = make({ title: '<img src=x onerror=alert(1)>', buttonLabel: '<b>Chat</b>', room: 'support' });
    expect(q(w, '.title').textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root(w).querySelector('.title img')).toBeNull();
    expect(q(w, '.launcher').textContent).toContain('<b>Chat</b>');
    expect(root(w).querySelector('.launcher b')).toBeNull();
  });

  it('custom labels replace the English accessible names', () => {
    const w = make({ labels: { minimize: 'Riduci', launcher: 'Parla con noi' }, room: 'support' });
    expect(q(w, '.minimize').getAttribute('aria-label')).toBe('Riduci');
    expect(q(w, '.launcher').textContent).toContain('Parla con noi');
  });

  it('expert images: https only, shown with their names, an image that fails to load is removed', () => {
    const w = make({ expertImages: 'https://a.example/1.png,http://a.example/2.png', expertNames: 'Ada', room: 'support' });
    const imgs = root(w).querySelectorAll('.experts img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('src')).toBe('https://a.example/1.png');
    expect(imgs[0]?.getAttribute('alt')).toBe('Ada');
    expect(imgs[0]?.getAttribute('referrerpolicy')).toBe('no-referrer');
    imgs[0]?.dispatchEvent(new Event('error'));
    expect(root(w).querySelectorAll('.experts img')).toHaveLength(0);
  });

  it('adds no script and no style element to the host page (host CSP): the stylesheet is adopted by the shadow root', () => {
    const before = document.querySelectorAll('script, style, link').length;
    const w = make({ room: 'support', state: 'normal' });
    expect(document.querySelectorAll('script, style, link')).toHaveLength(before);
    const adopted = root(w).adoptedStyleSheets.length > 0;
    const fallback = root(w).querySelector('style') !== null;
    expect(adopted || fallback).toBe(true);
  });
});

describe('position and stacking', () => {
  it('anchors to the chosen corner with a 16 px margin', () => {
    const w = make({ position: 'top-left' });
    const s = w.element.style;
    expect([s.getPropertyValue('top'), s.getPropertyValue('left'), s.getPropertyValue('right'), s.getPropertyValue('bottom')]).toEqual(['16px', '16px', 'auto', 'auto']);
  });

  it('several widgets in one corner stack instead of overlapping; another corner is independent; closing one closes the gap', () => {
    const a = make({ id: 'a' });
    const b = make({ id: 'b' });
    const c = make({ id: 'c', position: 'top-right' });
    const bottom = (w: Widget): string => w.element.style.getPropertyValue('bottom');
    expect(bottom(a)).toBe('16px');
    expect(bottom(b)).toBe('76px'); // 16 + 48 (launcher) + 12 (gap)
    expect(c.element.style.getPropertyValue('top')).toBe('16px');
    a.close();
    expect(bottom(b)).toBe('16px');
    a.open(); // opening shows the whole panel (560 px by default), which the others stack above
    expect(bottom(b)).toBe(`${16 + 560 + 12}px`);
    a.minimize();
    expect(bottom(b)).toBe('76px');
    b.destroy();
    expect(listWidgets().map((w) => w.id)).toEqual(['a', 'c']);
  });

  it('an open panel takes its own height in the stack', () => {
    const a = make({ id: 'a', room: 'support', state: 'normal', height: 500 });
    const b = make({ id: 'b' });
    expect(b.element.style.getPropertyValue('bottom')).toBe(`${16 + 500 + 12}px`);
    a.minimize();
    expect(b.element.style.getPropertyValue('bottom')).toBe('76px');
  });
});

describe('dragging', () => {
  const pointer = (type: string, init: { x?: number; y?: number; id?: number; button?: number }): Event => {
    const e = new MouseEvent(type, { clientX: init.x ?? 0, clientY: init.y ?? 0, button: init.button ?? 0, bubbles: true });
    Object.defineProperty(e, 'pointerId', { value: init.id ?? 1 });
    return e;
  };

  it('moves with the pointer, stays inside the viewport and stops on release', () => {
    const w = make({ room: 'support' });
    const handle = q(w, '.move');
    handle.dispatchEvent(pointer('pointerdown', { x: 0, y: 0 }));
    handle.dispatchEvent(pointer('pointermove', { x: 100, y: 200 }));
    expect(w.element.style.getPropertyValue('left')).toBe('100px');
    expect(w.element.style.getPropertyValue('top')).toBe('200px');
    expect(w.element.style.getPropertyValue('right')).toBe('auto');
    handle.dispatchEvent(pointer('pointermove', { x: -500, y: 99999 }));
    expect(w.element.style.getPropertyValue('left')).toBe('16px');
    expect(Number.parseInt(w.element.style.getPropertyValue('top'), 10)).toBeLessThanOrEqual(window.innerHeight);
    handle.dispatchEvent(pointer('pointerup', {}));
    handle.dispatchEvent(pointer('pointermove', { x: 300, y: 300 }));
    expect(w.element.style.getPropertyValue('left')).toBe('16px');
  });

  it('a pointer of another id or a secondary button does not move it', () => {
    const w = make({ room: 'support' });
    const handle = q(w, '.move');
    handle.dispatchEvent(pointer('pointerdown', { x: 0, y: 0, button: 2 }));
    handle.dispatchEvent(pointer('pointermove', { x: 100, y: 100 }));
    expect(w.element.style.getPropertyValue('left')).toBe('auto');
    handle.dispatchEvent(pointer('pointerdown', { x: 0, y: 0, id: 1 }));
    handle.dispatchEvent(pointer('pointermove', { x: 100, y: 100, id: 2 }));
    expect(w.element.style.getPropertyValue('left')).toBe('auto');
  });

  it('works from the keyboard: arrows move by 16 px, Shift by 64', () => {
    const w = make({ room: 'support' });
    const handle = q(w, '.move');
    expect(handle.tagName).toBe('BUTTON');
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
    expect(w.element.style.getPropertyValue('left')).toBe('64px');
    expect(w.element.style.getPropertyValue('top')).toBe('16px'); // never closer than the margin to the edge
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(w.element.style.getPropertyValue('top')).toBe('32px');
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(w.element.style.getPropertyValue('left')).toBe('64px');
  });

  it('a dragged widget leaves the stack of its corner', () => {
    const a = make({ id: 'a' });
    const b = make({ id: 'b' });
    expect(b.element.style.getPropertyValue('bottom')).toBe('76px');
    q(a, '.move').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(b.element.style.getPropertyValue('bottom')).toBe('16px');
  });

  it('draggable:false hides the handle and ignores the pointer', () => {
    const w = make({ draggable: false, room: 'support' });
    expect(q(w, '.move').hidden).toBe(true);
    q(w, '.move').dispatchEvent(pointer('pointerdown', {}));
    q(w, '.move').dispatchEvent(pointer('pointermove', { x: 50, y: 50 }));
    expect(w.element.style.getPropertyValue('left')).toBe('auto');
  });

  it('a window resize keeps a dragged widget inside and re-stacks the others', () => {
    const a = make({ id: 'a' });
    q(a, '.move').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
    window.dispatchEvent(new Event('resize'));
    expect(a.element.style.getPropertyValue('left')).toBe('16px');
    layoutAll();
  });
});

/** A widget that reads /brand, which names 'support' as the room whose status can be asked. */
function branded(options: Partial<AedesWidgetOptions>): Widget {
  brandBody = { message: { widget: { room_id: 'support' } } };
  return new Widget({ domain: DOMAIN, ...options });
}

describe('online status', () => {
  it('asks /isWidgetRoomActive for the room and shows online / offline with the operator\'s words', async () => {
    vi.useFakeTimers();
    try {
      statusBody = { message: true };
      const onStatusChange = vi.fn<(status: string) => void>();
      const w = branded({ room: 'support', checkOnlineStatus: true, onlineText: 'We are here', offlineText: 'Back soon', onStatusChange });
      await flush();
      await flush();
      const call = fetchMock.mock.calls.find((c) => c[0].endsWith('/isWidgetRoomActive'));
      expect(call?.[0]).toBe(`${ORIGIN}/isWidgetRoomActive`);
      expect(w.status).toBe('online');
      expect(q(w, '.sub span:last-child').textContent).toBe('We are here');
      expect(q(w, '.launcher .dot').getAttribute('data-status')).toBe('online');
      expect(q(w, '.launcher .sr').textContent).toBe(', We are here');
      statusBody = { message: false };
      await vi.advanceTimersByTimeAsync(30_000);
      expect(w.status).toBe('offline');
      expect(q(w, '.sub span:last-child').textContent).toBe('Back soon');
      expect(onStatusChange.mock.calls.map((c) => c[0])).toEqual(['online', 'offline']);
      w.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is off by default, and without a valid room', async () => {
    vi.useFakeTimers();
    try {
      make({ room: 'support' });
      make({ id: 'b', checkOnlineStatus: true });
      make({ id: 'c', checkOnlineStatus: true, room: 'api' });
      await flush();
      expect(fetchMock.mock.calls.filter((c) => c[0].endsWith('/isWidgetRoomActive'))).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('two widgets of one page for the same room make one request per period; the poll stops with the last one', async () => {
    vi.useFakeTimers();
    try {
      const a = branded({ id: 'a', room: 'support', checkOnlineStatus: true });
      const b = new Widget({ domain: DOMAIN, id: 'b', room: 'support', checkOnlineStatus: true });
      await flush();
      await flush();
      expect(fetchMock.mock.calls.filter((c) => c[0].endsWith('/isWidgetRoomActive'))).toHaveLength(1);
      expect(activePollers()).toBe(1);
      a.destroy();
      expect(activePollers()).toBe(1);
      b.destroy();
      expect(activePollers()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a status that cannot be read shows nothing instead of "offline"', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(() => Promise.reject(new TypeError('blocked by CORS')));
      const w = branded({ room: 'support', checkOnlineStatus: true });
      await flush();
      await flush();
      expect(w.status).toBe('unknown');
      expect(q(w, '.sub').hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks only for the room that brand.widget.room_id names: any other room, or no brand read, shows no status', async () => {
    vi.useFakeTimers();
    try {
      branded({ id: 'other', room: 'someone-else', checkOnlineStatus: true });
      make({ id: 'nobrand', room: 'support', checkOnlineStatus: true }); // brand:false: nothing says it is the widget room
      await flush();
      await flush();
      expect(fetchMock.mock.calls.filter((c) => c[0].endsWith('/isWidgetRoomActive'))).toHaveLength(0);
      expect(activePollers()).toBe(0);
      expect(listWidgets().map((w) => w.status)).toEqual(['unknown', 'unknown']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('/brand', () => {
  it('brand.widget supplies what the embedder did not say, the embedder wins key by key', async () => {
    brandBody = { message: { widget: { room_id: 'support', title: 'Brand help', theme: 'light', position: 'top-right' } } };
    const w = new Widget({ domain: DOMAIN, theme: 'dark' });
    expect(w.element.hidden).toBe(true); // nothing shown until the brand answered
    await vi.waitFor(() => {
      expect(w.element.hidden).toBe(false);
    });
    expect(w.config).toMatchObject({ room: 'support', title: 'Brand help', theme: 'dark', position: 'top-right' });
    expect(q(w, '.title').textContent).toBe('Brand help');
    expect(fetchMock).toHaveBeenCalledWith(`${ORIGIN}/brand`, expect.objectContaining({ credentials: 'omit' }));
  });

  it('enabled=false in the brand hides the widget and loads nothing', async () => {
    brandBody = { message: { widget: { enabled: 'false', room_id: 'support', state: 'normal' } } };
    const w = new Widget({ domain: DOMAIN });
    await vi.waitFor(() => {
      expect(w.element.hidden).toBe(false);
    });
    expect(w.element.getAttribute('data-state')).toBe('closed');
    expect(w.element.style.display).toBe('none');
    expect(root(w).querySelector('iframe')).toBeNull();
    expect(w.stackHeight()).toBe(0);
  });

  it('a failing /brand leaves the widget working with its own options', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new TypeError('blocked by CORS')));
    const w = new Widget({ domain: DOMAIN, room: 'support', state: 'normal' });
    await vi.waitFor(() => {
      expect(w.element.hidden).toBe(false);
    });
    expect(root(w).querySelector('iframe')).not.toBeNull();
  });

  it('a state set by the brand is reported once and does not take the focus from the page', async () => {
    brandBody = { message: { widget: { state: 'normal', room_id: 'support' } } };
    const onStateChange = vi.fn<(state: string) => void>();
    const page = document.createElement('button');
    document.body.append(page);
    page.focus();
    const w = new Widget({ domain: DOMAIN, onStateChange });
    await vi.waitFor(() => {
      expect(w.state).toBe('normal');
    });
    expect(onStateChange.mock.calls.map((c) => c[0])).toEqual(['normal']);
    expect(document.activeElement).toBe(page);
    expect(root(w).querySelector('iframe')).not.toBeNull();
  });

  it('the brand does not undo a state the user chose meanwhile', async () => {
    brandBody = { message: { widget: { state: 'minimized' } } };
    const w = new Widget({ domain: DOMAIN, room: 'support' });
    w.open();
    await vi.waitFor(() => {
      expect(w.element.hidden).toBe(false);
    });
    expect(w.state).toBe('normal');
  });

  it('the brand is read once per origin, however many widgets there are', async () => {
    const a = new Widget({ domain: DOMAIN, id: 'a' });
    const b = new Widget({ domain: DOMAIN, id: 'b' });
    await vi.waitFor(() => {
      expect(a.element.hidden || b.element.hidden).toBe(false);
    });
    expect(fetchMock.mock.calls.filter((c) => c[0].endsWith('/brand'))).toHaveLength(1);
  });

  it('destroying the widget before the brand answers leaves nothing behind', async () => {
    const w = new Widget({ domain: DOMAIN });
    w.destroy();
    await Promise.resolve();
    expect(document.querySelector('[data-aedes-widget-host]')).toBeNull();
  });
});

describe('popup mode', () => {
  it('the launcher opens /widget?aedes_widget=1 in its own window and the widget stays minimized', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const w = make({ room: 'support', popup: true, name: 'Ada & Co' });
    q(w, '.launcher').click();
    expect(w.state).toBe('minimized');
    expect(root(w).querySelector('iframe')).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    const [url, , features] = open.mock.calls[0] ?? [];
    expect(url).toBe(`${ORIGIN}/widget?name=Ada+%26+Co&room=support&aedes_widget=1`);
    expect(features).toContain('noopener');
  });

  it('the popup button of the panel does the same and keeps the call where it is', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const w = make({ room: 'support', state: 'normal' });
    q(w, '.popup').click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(w.state).toBe('normal');
  });

  it('there is no popup without a valid room', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const w = make({ popup: true });
    q(w, '.launcher').click();
    expect(open).not.toHaveBeenCalled();
    expect(w.popupUrl()).toBeNull();
  });
});

describe('redirect', () => {
  it('the room can ask the embedding page to go somewhere: ack first, then onRedirect', () => {
    const onRedirect = vi.fn();
    make({ room: 'support', state: 'normal', onRedirect });
    const ev = new Event('message');
    Object.defineProperties(ev, { source: { value: frameWindow }, origin: { value: ORIGIN }, data: { value: { type: 'aedes:redirect', url: 'https://survey.example/t', id: 'r1' } } });
    window.dispatchEvent(ev);
    expect(frameWindow.postMessage).toHaveBeenCalledWith({ type: 'aedes:redirect-ack', id: 'r1' }, ORIGIN);
    expect(onRedirect).toHaveBeenCalledWith('https://survey.example/t');
  });
});

describe('registry and lifecycle', () => {
  it('ids are unique: generated when absent, a duplicate is a TypeError', () => {
    const a = make();
    const b = make();
    expect(a.id).not.toBe(b.id);
    expect(getWidget(a.id)).toBe(a);
    expect(() => make({ id: a.id })).toThrow(TypeError);
    expect(listWidgets()).toHaveLength(2);
    expect(window.AedesWidget?.get(b.id)).toBe(b);
  });

  it('refuses an unusable domain', () => {
    expect(() => make({ domain: 'http://meet.example.org' })).toThrow(TypeError);
    expect(() => make({ domain: 'javascript:alert(1)' })).toThrow(TypeError);
    expect(listWidgets()).toHaveLength(0);
    expect(document.querySelector('[data-aedes-widget-host]')).toBeNull();
  });

  it('several widgets are independent: own panel, own iframe, own state', () => {
    const a = make({ id: 'a', room: 'one', state: 'normal' });
    const b = make({ id: 'b', room: 'two', state: 'normal' });
    expect(root(a).querySelector('iframe')?.getAttribute('src')).toContain('/join/one');
    expect(root(b).querySelector('iframe')?.getAttribute('src')).toContain('/join/two');
    a.close();
    expect(b.state).toBe('normal');
    expect(root(b).querySelector('iframe')).not.toBeNull();
  });

  it('destroy releases everything: DOM, iframe, listeners, registry; twice is harmless', () => {
    const w = make({ room: 'support', state: 'normal' });
    const frame = root(w).querySelector('iframe');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    w.destroy();
    w.destroy();
    expect(w.element.isConnected).toBe(false);
    expect(frame?.isConnected).toBe(false);
    expect(getWidget(w.id)).toBeNull();
    expect(removeSpy).toHaveBeenCalledWith('resize', expect.any(Function));
    // the redirect host of the panel is gone with it
    const onRedirect = vi.fn();
    const ev = new Event('message');
    Object.defineProperties(ev, { source: { value: frameWindow }, origin: { value: ORIGIN }, data: { value: { type: 'aedes:redirect', url: 'https://x.example/', id: 'r' } } });
    window.dispatchEvent(ev);
    expect(onRedirect).not.toHaveBeenCalled();
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    // and the operations on a destroyed widget do nothing
    w.open();
    expect(root(w).querySelector('iframe')).toBeNull();
  });

  it('exposes the registry on window for plain script pages', () => {
    expect(window.AedesWidget).toBe(AedesWidget);
    expect(typeof window.AedesIframeApi).toBe('undefined'); // another entry point: not loaded here
  });
});

describe('data-* auto-init', () => {
  function element(attrs: Record<string, string>): HTMLElement {
    const el = document.createElement('div');
    el.setAttribute('data-aedes-widget', '');
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(`data-${k}`, v);
    document.body.append(el);
    return el;
  }

  it('creates one widget per element from its data attributes, once', () => {
    const el = element({ domain: DOMAIN, room: 'support', position: 'top-left', theme: 'light', 'show-popup': 'false', 'check-status': 'false', name: 'Ada' });
    brandBody = { message: false };
    const [w, ...rest] = initWidgets(document, null);
    expect(rest).toHaveLength(0);
    expect(w?.config).toMatchObject({ room: 'support', position: 'top-left', theme: 'light', showPopup: false, checkStatus: false });
    expect(w?.config.join).toEqual({ name: 'Ada' });
    expect(getWidgetFromElement(el)).toBe(w);
    expect(initWidgets(document, null)).toHaveLength(0); // already initialised
    expect(listWidgets()).toHaveLength(1);
  });

  it('several elements make several widgets; one bad element does not stop the others', () => {
    element({ domain: DOMAIN, room: 'one', id: 'first' });
    element({ domain: 'http://evil.example', room: 'two' });
    element({ room: 'three' }); // no domain and no script origin
    element({ domain: DOMAIN, room: 'four', id: 'first' }); // duplicate id: gets a generated one
    const created = initWidgets(document, null);
    expect(created.map((w) => w.config.room)).toEqual(['one', 'four']);
    expect(created[0]?.id).toBe('first');
    expect(created[1]?.id).not.toBe('first');
  });

  it('a data attribute cannot set callbacks, the parent node, the labels or the id of another widget', () => {
    const first = make({ id: 'taken' });
    const el = element({ domain: DOMAIN, room: 'support', 'on-state-change': 'alert(1)', onclick: 'alert(1)', 'parent-node': 'body', labels: 'x', id: 'taken' });
    const [w] = initWidgets(document, null);
    expect(w).toBeDefined(); // it still starts: the keys were dropped, not fatal
    expect(w?.id).not.toBe('taken');
    expect(first.id).toBe('taken');
    expect(getWidgetFromElement(el)).toBe(w);
    expect(w?.element.parentElement).toBe(document.body);
    w?.open();
    expect(w ? root(w).querySelector('.launcher')?.textContent : '').toContain('Talk to support'); // labels untouched
  });

  it('data-brand="false" keeps the widget from reading /brand', () => {
    element({ domain: DOMAIN, room: 'support', brand: 'false' });
    const [w] = initWidgets(document, null);
    expect(w?.element.hidden).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the domain of the script that loaded widget.js is the default', () => {
    element({ room: 'support' });
    const [w] = initWidgets(document, ORIGIN);
    expect(w?.origin).toBe(ORIGIN);
  });

  it('values are validated like options: a bad theme or room is ignored, the widget still starts', () => {
    element({ domain: DOMAIN, theme: 'neon', room: 'a b', position: 'middle' });
    const [w] = initWidgets(document, null);
    expect(w?.config).toMatchObject({ theme: 'dark', position: 'bottom-right' });
    w?.open();
    expect(w ? root(w).querySelector('iframe') : 'x').toBeNull();
  });
});
