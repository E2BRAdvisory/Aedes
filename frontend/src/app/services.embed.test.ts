// P5-T27: the embed facade of services.ts (bridge, status poll, widget page) over the real modules.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REDIRECT_ACK_TIMEOUT_MS, embed } from './services';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('embed facade', () => {
  it('redirect: a page that is not framed navigates by itself; a URL that is not http(s) does nothing', async () => {
    const navigate = vi.fn();
    await expect(embed.redirect('https://survey.example/thanks', { navigate })).resolves.toBe('navigated');
    expect(navigate).toHaveBeenCalledWith('https://survey.example/thanks');
    navigate.mockClear();
    await expect(embed.redirect('javascript:alert(1)', { navigate })).resolves.toBe('rejected');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('redirect: the ack window is 500 ms', () => {
    expect(REDIRECT_ACK_TIMEOUT_MS).toBe(500);
  });

  it('this test page is not framed and nothing is blocked', () => {
    expect(embed.isFramed()).toBe(false);
    expect(embed.blockedMedia()).toEqual([]);
  });

  it('watchStatus polls this server for the room and stops on unsubscribe', async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(() => Promise.resolve(new Response(JSON.stringify({ message: true }))));
    vi.stubGlobal('fetch', fetchMock);
    const seen: string[] = [];
    const stop = embed.watchStatus('support', (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/isWidgetRoomActive');
    expect(seen).toEqual(['online']);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('widget page: brand.widget narrowed by the address, and the join path', () => {
    const view = embed.buildWidgetPage({ room_id: 'support' }, '?aedes_widget=1');
    expect(embed.widgetJoinPath(view, 'Ada')).toBe('/join/support?name=Ada&aedes_widget=1');
  });
});
