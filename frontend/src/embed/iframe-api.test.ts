import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AedesIframeApi, attachRedirectHost, cleanLength } from './iframe-api';
import { IFRAME_ALLOW } from './common';
import { stubFramePages } from './testing';

const ORIGIN = 'https://meet.example.org';
let container: HTMLElement;
let restoreFrames: () => void;
let frameWindow: { postMessage: ReturnType<typeof vi.fn> };
const made: AedesIframeApi[] = [];
/** Every embed is destroyed after its test: a leaked one would keep answering the messages of the next test. */
function make(domain: string, options: ConstructorParameters<typeof AedesIframeApi>[1]): AedesIframeApi {
  const api = new AedesIframeApi(domain, options);
  made.push(api);
  return api;
}

function message(init: { source: unknown; origin: string; data: unknown }): void {
  const ev = new Event('message');
  Object.defineProperties(ev, { source: { value: init.source }, origin: { value: init.origin }, data: { value: init.data } });
  window.dispatchEvent(ev);
}

beforeEach(() => {
  restoreFrames = stubFramePages(); // no page load, no network; the content window is a stand-in below
  frameWindow = { postMessage: vi.fn() };
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(frameWindow as unknown as Window);
  container = document.createElement('div');
  document.body.append(container);
});
afterEach(() => {
  for (const api of made.splice(0)) api.destroy();
  container.remove();
  restoreFrames();
});

describe('AedesIframeApi', () => {
  it('appends one iframe with the permission delegation of the room and the join URL', () => {
    const api = make('meet.example.org', { room: 'standup', name: 'Ada', audio: false, parentNode: container });
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(api.iframe.getAttribute('allow')).toBe('camera; microphone; display-capture; fullscreen; clipboard-read; clipboard-write; web-share; autoplay');
    expect(api.iframe.getAttribute('allow')).toBe(IFRAME_ALLOW);
    expect(api.iframe.getAttribute('src')).toBe(`${ORIGIN}/join/standup?name=Ada&audio=false`);
    expect(api.origin).toBe(ORIGIN);
    expect(api.iframe.style.border).toMatch(/^0/);
    expect(api.iframe.getAttribute('title')).toBe('Aedes video room');
  });

  it('sizes: default 100% x 640, numbers are pixels, odd values fall back', () => {
    const size = (f: HTMLIFrameElement): string[] => [f.style.getPropertyValue('width'), f.style.getPropertyValue('height')];
    expect(size(make(ORIGIN, { room: 'a', parentNode: container }).iframe)).toEqual(['100%', '640px']);
    // CSS units survive (the width/height attributes of an iframe only know pixels: 70vh would become 70 px)
    expect(size(make(ORIGIN, { room: 'b', width: 800, height: '70vh', parentNode: container }).iframe)).toEqual(['800px', '70vh']);
    expect(size(make(ORIGIN, { room: 'd', width: '50vw', height: '480', parentNode: container }).iframe)).toEqual(['50vw', '480px']);
    expect(size(make(ORIGIN, { room: 'c', width: 'calc(1px)', height: -5, parentNode: container }).iframe)).toEqual(['100%', '640px']);
    const f = make(ORIGIN, { room: 'e', height: '70vh', parentNode: container }).iframe;
    expect(f.getAttribute('height')).toBeNull(); // no attribute: it would be read as pixels
    expect(cleanLength('expression(alert(1))', 'x')).toBe('x');
  });

  it('appends to document.body without parentNode, and destroy() removes the iframe', () => {
    const api = make(ORIGIN, { room: 'a' });
    expect(api.iframe.parentElement).toBe(document.body);
    api.destroy();
    expect(api.iframe.isConnected).toBe(false);
    api.destroy(); // twice is harmless
  });

  it('every option goes through the validators and is URL-encoded', () => {
    const api = make(ORIGIN, {
      room: 'standup',
      name: 'Ada & Co #1',
      avatar: 'https://a.example/me.png',
      audio: true,
      video: false,
      screen: false,
      chat: true,
      hide: true,
      notify: false,
      duration: '30:00',
      token: 'abc.def',
      parentNode: container,
    });
    const url = new URL(api.iframe.getAttribute('src') ?? '');
    expect(url.hash).toBe('');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      name: 'Ada & Co #1',
      avatar: 'https://a.example/me.png',
      audio: 'true',
      video: 'false',
      screen: 'false',
      chat: 'true',
      hide: 'true',
      notify: 'false',
      duration: '30:00',
      token: 'abc.def',
    });
  });

  it('drops an invalid optional value instead of passing it to the room', () => {
    const api = make(ORIGIN, { room: 'a', avatar: 'javascript:alert(1)', token: 'bad token', duration: 'soon', parentNode: container });
    expect(api.iframe.getAttribute('src')).toBe(`${ORIGIN}/join/a`);
  });

  it('refuses an unusable domain, room or parent (a TypeError, nothing is appended)', () => {
    expect(() => make('http://meet.example.org', { room: 'a', parentNode: container })).toThrow(TypeError);
    expect(() => make('javascript:alert(1)', { room: 'a', parentNode: container })).toThrow(TypeError);
    expect(() => make(ORIGIN, { room: 'a b', parentNode: container })).toThrow(TypeError);
    expect(() => make(ORIGIN, { room: 'api', parentNode: container })).toThrow(TypeError);
    expect(() => make(ORIGIN, { room: 'a', parentNode: {} as Element })).toThrow(TypeError);
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('a #clavis in the domain never reaches the iframe URL', () => {
    const api = make(`${ORIGIN}/#clavis=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, { room: 'a', parentNode: container });
    expect(api.iframe.getAttribute('src')).not.toContain('clavis');
    expect(api.iframe.getAttribute('src')).toBe(`${ORIGIN}/join/a`);
  });

  it('a host page CSP that blocks the frame is reported once through onError, only for this origin', () => {
    const onError = vi.fn();
    const api = make(ORIGIN, { room: 'a', parentNode: container, onError });
    const violation = (directive: string, blocked: string): Event => {
      const ev = new Event('securitypolicyviolation');
      Object.defineProperties(ev, { violatedDirective: { value: directive }, blockedURI: { value: blocked } });
      return ev;
    };
    document.dispatchEvent(violation('script-src-elem', ORIGIN + '/x.js'));
    document.dispatchEvent(violation('frame-src', 'https://other.example/join/a'));
    expect(onError).not.toHaveBeenCalled();
    document.dispatchEvent(violation('frame-src', `${ORIGIN}/join/a`));
    expect(onError).toHaveBeenCalledWith({ code: 'frame_blocked' });
    api.destroy();
    document.dispatchEvent(violation('frame-src', `${ORIGIN}/join/a`));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('redirect host (the embedding side of the bridge)', () => {
  const request = { type: 'aedes:redirect', url: 'https://survey.example/thanks', id: 'req-1' };

  it('acks to the Aedes origin first, then hands the URL to onRedirect', () => {
    const order: string[] = [];
    frameWindow.postMessage.mockImplementation(() => order.push('ack'));
    const onRedirect = vi.fn(() => order.push('redirect'));
    const api = make(ORIGIN, { room: 'a', parentNode: container, onRedirect });
    message({ source: frameWindow, origin: ORIGIN, data: request });
    expect(frameWindow.postMessage).toHaveBeenCalledWith({ type: 'aedes:redirect-ack', id: 'req-1' }, ORIGIN);
    expect(onRedirect).toHaveBeenCalledWith('https://survey.example/thanks');
    expect(order).toEqual(['ack', 'redirect']);
    api.destroy();
  });

  it.each([
    ['another origin', { source: 'frame', origin: 'https://evil.example', data: request }],
    ['another window', { source: 'other', origin: ORIGIN, data: request }],
    ['a javascript: URL', { source: 'frame', origin: ORIGIN, data: { ...request, url: 'javascript:alert(1)' } }],
    ['credentials in the URL', { source: 'frame', origin: ORIGIN, data: { ...request, url: 'https://u:p@a.example' } }],
    ['a bad id', { source: 'frame', origin: ORIGIN, data: { ...request, id: 'a b' } }],
    ['another type', { source: 'frame', origin: ORIGIN, data: { ...request, type: 'mirotalk:redirect' } }],
    ['a non-object', { source: 'frame', origin: ORIGIN, data: 'aedes:redirect' }],
  ])('ignores %s', (_label, init) => {
    const onRedirect = vi.fn();
    const api = make(ORIGIN, { room: 'a', parentNode: container, onRedirect });
    message({ ...init, source: init.source === 'frame' ? frameWindow : {} });
    expect(onRedirect).not.toHaveBeenCalled();
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    api.destroy();
  });

  it('stops listening after destroy()', () => {
    const onRedirect = vi.fn();
    const api = make(ORIGIN, { room: 'a', parentNode: container, onRedirect });
    api.destroy();
    message({ source: frameWindow, origin: ORIGIN, data: request });
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('two iframes on one page answer only their own frame', () => {
    const other = { postMessage: vi.fn() };
    const first = make(ORIGIN, { room: 'a', parentNode: container, onRedirect: vi.fn() });
    const onSecond = vi.fn();
    vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockImplementation(function (this: HTMLIFrameElement) {
      return (this === first.iframe ? frameWindow : other) as unknown as Window;
    });
    const second = make(ORIGIN, { room: 'b', parentNode: container, onRedirect: onSecond });
    message({ source: other, origin: ORIGIN, data: request });
    expect(onSecond).toHaveBeenCalledTimes(1);
    expect(other.postMessage).toHaveBeenCalledTimes(1);
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    first.destroy();
    second.destroy();
  });

  it('the default action navigates the embedding page', () => {
    const win = new EventTarget() as unknown as Window;
    const assign = vi.fn();
    (win as unknown as { location: unknown }).location = { assign };
    const iframe = document.createElement('iframe');
    const detach = attachRedirectHost(iframe, ORIGIN, undefined, win);
    const ev = new Event('message');
    Object.defineProperties(ev, { source: { value: frameWindow }, origin: { value: ORIGIN }, data: { value: request } });
    win.dispatchEvent(ev);
    expect(assign).toHaveBeenCalledWith('https://survey.example/thanks');
    detach();
  });
});
