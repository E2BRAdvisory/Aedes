import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadBrand } from './brand';
import { navigate } from './navigation';
import { GoogleFallback, Telemetry } from './TelemetryHost';

const ID = '7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13';

/** happy-dom runs the error path of a script load at once; capture the element instead so the test decides what the "network" does. */
function captureScripts(): HTMLScriptElement[] {
  const scripts: HTMLScriptElement[] = [];
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    for (const n of nodes) if (n instanceof HTMLScriptElement) scripts.push(n);
  });
  return scripts;
}

afterEach(() => {
  cleanup();
  document.getElementById('aedes-google-translate')?.remove();
  Reflect.deleteProperty(window, '__aedesGoogleTranslateInit');
  Reflect.deleteProperty(window, 'umami');
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

const jsonResponse = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));

describe('Telemetry', () => {
  let scripts: HTMLScriptElement[] = [];
  beforeEach(() => {
    scripts = captureScripts();
  });

  it('server says off: one request to /stats, no script, nothing else on the network', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => jsonResponse({ enabled: false }));
    render(<Telemetry />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(fetchMock.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : ''))).toEqual(['/stats']);
    expect(scripts).toHaveLength(0);
  });

  it('server says on: loads the script, counts the page and each navigation as route templates', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => jsonResponse({ enabled: true, src: 'https://stats.example.org/script.js', id: ID }));
    const track = vi.fn();
    (window as unknown as Record<string, unknown>)['umami'] = { track };
    window.history.replaceState(null, '', '/join/private-room?name=Ada');
    render(<Telemetry />);
    await vi.waitFor(() => {
      expect(scripts).toHaveLength(1);
    });
    scripts[0]?.dispatchEvent(new Event('load'));
    expect(track).toHaveBeenCalledTimes(1);
    act(() => {
      navigate('/privacy');
    });
    expect(track).toHaveBeenCalledTimes(2);
    const urls = track.mock.calls.map((c) => (c[0] as (p: Record<string, unknown>) => Record<string, unknown>)({})['url']);
    expect(urls).toEqual(['/join/:room', '/privacy']);
  });

  it('unmounting before the answer arrives starts nothing; unmounting after removes the script', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => jsonResponse({ enabled: true, src: 'https://stats.example.org/script.js', id: ID }));
    const early = render(<Telemetry />);
    early.unmount();
    await new Promise((r) => setTimeout(r, 10));
    expect(scripts).toHaveLength(0);
    const remove = vi.spyOn(Element.prototype, 'remove');
    const late = render(<Telemetry />);
    await vi.waitFor(() => {
      expect(scripts).toHaveLength(1);
    });
    late.unmount();
    expect(remove).toHaveBeenCalled(); // the script goes with the page
  });

  it('sentry in /stats loads the reporter even with enabled:false, and no Umami script is added', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
      typeof input === 'string' && input === '/stats' ? jsonResponse({ enabled: false, sentry: { dsn: 'https://k@sentry.example.org/1' } }) : Promise.resolve(new Response('{}')),
    );
    const add = vi.spyOn(window, 'addEventListener');
    render(<Telemetry />);
    await vi.waitFor(() => {
      expect(add.mock.calls.some(([type]) => type === 'unhandledrejection')).toBe(true);
    });
    expect(scripts).toHaveLength(0);
  });

  it('an invalid sentry object is not enough to start anything', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => jsonResponse({ enabled: false, sentry: { dsn: 'http://k@sentry.example.org/1' } }));
    const add = vi.spyOn(window, 'addEventListener');
    render(<Telemetry />);
    await new Promise((r) => setTimeout(r, 30));
    expect(add.mock.calls.some(([type]) => type === 'unhandledrejection')).toBe(false);
  });

  it('a /stats that fails is not an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new TypeError('offline')));
    render(<Telemetry />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(scripts).toHaveLength(0);
  });
});

describe('GoogleFallback', () => {
  let scripts: HTMLScriptElement[] = [];
  beforeEach(() => {
    scripts = captureScripts();
  });
  const setBrand = async (translationFallback: string) => {
    await act(async () => {
      await loadBrand({ fetch: (() => jsonResponse({ message: { app: { name: 'Acme' }, translationFallback } })) as unknown as typeof fetch, storage: null });
    });
  };

  it('with the default brand no Google script is ever added', async () => {
    await setBrand('none');
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nl-NL']);
    render(<GoogleFallback />);
    await new Promise((r) => setTimeout(r, 20));
    expect(scripts).toHaveLength(0);
  });

  it('with "google" and a language we do not ship, adds the widget script; with a shipped language it does not', async () => {
    await setBrand('google');
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['it-IT']);
    const first = render(<GoogleFallback />);
    await new Promise((r) => setTimeout(r, 20));
    expect(scripts).toHaveLength(0);
    first.unmount();
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nl-NL']);
    render(<GoogleFallback />);
    await vi.waitFor(() => {
      expect(scripts[0]?.src).toContain('https://translate.google.com/translate_a/element.js');
    });
    scripts[0]?.dispatchEvent(new Event('error')); // CSP says no: fine
    await new Promise((r) => setTimeout(r, 10));
    expect(document.getElementById('aedes-google-translate')).toBeNull();
  });

  describe('never in a room', () => {
    const enter = (path: string) => {
      act(() => {
        navigate(path);
      });
    };

    it.each(['/join', '/join/standup-1', '/activeRooms'])('%s: the widget script is never added, even for a language we do not ship', async (path) => {
      await setBrand('google');
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nl-NL']);
      window.history.replaceState(null, '', path);
      render(<GoogleFallback />);
      await new Promise((r) => setTimeout(r, 30));
      expect(scripts).toHaveLength(0);
      expect(document.getElementById('aedes-google-translate')).toBeNull();
    });

    it('walking into a room while the widget is still loading cancels the start: the late callback builds nothing', async () => {
      await setBrand('google');
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nl-NL']);
      window.history.replaceState(null, '', '/');
      render(<GoogleFallback />);
      await vi.waitFor(() => {
        expect(scripts).toHaveLength(1);
      });
      const Element = vi.fn();
      (window as unknown as Record<string, unknown>)['google'] = { translate: { TranslateElement: Element } };
      enter('/activeRooms');
      await vi.waitFor(() => {
        expect(document.getElementById('aedes-google-translate')).toBeNull();
      });
      (window as unknown as { __aedesGoogleTranslateInit?: () => void }).__aedesGoogleTranslateInit?.();
      expect(Element).not.toHaveBeenCalled();
      Reflect.deleteProperty(window, 'google');
    });

    it('walking into a room with the widget running stops it (the page goes back to its own language); out of the room it may start again', async () => {
      await setBrand('google');
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nl-NL']);
      window.history.replaceState(null, '', '/');
      render(<GoogleFallback />);
      await vi.waitFor(() => {
        expect(scripts).toHaveLength(1);
      });
      const holder = document.getElementById('aedes-google-translate');
      expect(holder).not.toBeNull();
      enter('/join/standup-1');
      await vi.waitFor(() => {
        expect(document.getElementById('aedes-google-translate')).toBeNull();
      });
      enter('/privacy');
      await vi.waitFor(() => {
        expect(scripts).toHaveLength(2);
      });
    });
  });
});
