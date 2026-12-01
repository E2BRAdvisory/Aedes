// P5-T09: the shared player panel (YouTube/Vimeo frames, direct media, click-to-play, CSP-blocked frames, closing).
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { Player } from './Player';
import { loadEnglish, mockPlayer, resetPlayerState, seedPeers, stubFramePages, stubMedia, toastTexts } from './testing';

const ID = 'dQw4w9WgXcQ';
const MP4 = 'https://cdn.example.org/a/clip.mp4';
const MP3 = 'https://cdn.example.org/a/song.mp3';

const open = (url: string, by: string | null = 'bob', scope: 'room' | 'private' = 'room'): void => {
  act(() => {
    collabStore.getState().setPlayer(url, by, scope);
  });
};

/** What the browser dispatches when the CSP refuses a frame. */
function violation(blockedURI: string, effectiveDirective = 'frame-src'): void {
  const event = new Event('securitypolicyviolation');
  Object.assign(event, { blockedURI, effectiveDirective, violatedDirective: effectiveDirective });
  act(() => {
    document.dispatchEvent(event);
  });
}

let media: ReturnType<typeof stubMedia>;
let restoreFrames: () => void;
beforeEach(async () => {
  restoreFrames = stubFramePages();
  resetPlayerState();
  await loadEnglish();
  seedPeers('bob');
  media = stubMedia();
});
afterEach(() => {
  restoreFrames();
  cleanup();
  resetPlayerState();
});

describe('Player: nothing open', () => {
  it('renders nothing', () => {
    const { container } = render(<Player api={mockPlayer()} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('Player: YouTube', () => {
  it('embeds youtube-nocookie.com with an address rebuilt from the id, sandboxed and without autoplay', () => {
    open(`https://www.youtube.com/watch?v=${ID}&x=%22%3E%3Cscript%3E`);
    render(<Player api={mockPlayer()} />);
    const frame = screen.getByTitle('Shared video');
    expect(frame.getAttribute('src')).toBe(`https://www.youtube-nocookie.com/embed/${ID}?rel=0&playsinline=1`);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-presentation');
    expect(frame.getAttribute('allow')).not.toContain('autoplay');
    expect(document.querySelector('video, audio')).toBeNull();
  });

  it('is a labelled region whose heading names it and whose byline names the sharer', () => {
    open(`https://youtu.be/${ID}`);
    render(<Player api={mockPlayer()} />);
    const region = screen.getByRole('region', { name: 'Shared video' });
    expect(within(region).getByRole('heading', { name: 'Shared video' })).toBeTruthy();
    expect(within(region).getByText('Shared by N-bob')).toBeTruthy();
  });

  it('says "Shared by you" for the sharer', () => {
    roomStore.setState({ selfPeerId: 'me' });
    open(`https://youtu.be/${ID}`, 'me');
    render(<Player api={mockPlayer()} />);
    expect(screen.getByText('Shared by you')).toBeTruthy();
  });

  it('an invalid id is not embedded: a card explains that the link cannot be played', () => {
    open('https://www.youtube.com/watch?v=short');
    render(<Player api={mockPlayer()} />);
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText('This link cannot be played here.')).toBeTruthy();
  });

  it('a frame the CSP blocks is replaced by a card with the service and a link to the video', () => {
    open(`https://youtu.be/${ID}`);
    render(<Player api={mockPlayer()} />);
    violation('https://www.youtube-nocookie.com/embed/x');
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/YouTube is not allowed by this server's security policy/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Open on YouTube' });
    expect(link.getAttribute('href')).toBe(`https://www.youtube.com/watch?v=${ID}`);
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.getAttribute('target')).toBe('_blank');
  });
});

describe('Player: link under the frame', () => {
  it.each([
    ['YouTube', `https://youtu.be/${ID}`, `https://www.youtube.com/watch?v=${ID}`],
    ['Vimeo', 'https://vimeo.com/76979871', 'https://vimeo.com/76979871'],
  ])('%s: "Open on" stays visible below the frame, as a new-tab link; the sandbox has no popups', (service, url, href) => {
    open(url);
    render(<Player api={mockPlayer()} />);
    const frame = screen.getByTitle('Shared video');
    const link = screen.getByRole('link', { name: `Open on ${service}` });
    expect(link.getAttribute('href')).toBe(href);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(frame.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(frame.getAttribute('sandbox')).not.toContain('allow-popups');
  });

  it('is replaced, not duplicated, by the card when the frame is blocked', () => {
    open('https://vimeo.com/76979871');
    render(<Player api={mockPlayer()} />);
    violation('https://player.vimeo.com/video/76979871');
    expect(screen.getAllByRole('link', { name: 'Open on Vimeo' })).toHaveLength(1);
  });
});

describe('Player: placement', () => {
  it('sits at the foot of the Spatium row: no header or dock offset (the row is already between them)', () => {
    const css = readFileSync(path.join(import.meta.dirname, 'Player.css'), 'utf8');
    const rule = /\.ae-player \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('inset-block-end: 1rem;');
    expect(rule).toContain('max-block-size: calc(100% - 2rem);');
    expect(rule).not.toMatch(/--dock-height|--header-height/);
  });
});

describe('Player: Vimeo (needs http.csp.extra_frame_src on the server)', () => {
  const VIMEO = 'https://vimeo.com/76979871';

  it('tries the embed by default', () => {
    open(VIMEO);
    render(<Player api={mockPlayer()} />);
    expect(screen.getByTitle('Shared video').getAttribute('src')).toBe('https://player.vimeo.com/video/76979871');
  });

  it('when the CSP blocks it (the default policy), shows a localised explanation naming extra_frame_src and a link to Vimeo', () => {
    open(VIMEO);
    render(<Player api={mockPlayer()} />);
    violation('https://player.vimeo.com/video/76979871');
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain("Vimeo is not allowed by this server's security policy. A server administrator can add it to http.csp.extra_frame_src.");
    expect(screen.getByRole('link', { name: 'Open on Vimeo' }).getAttribute('href')).toBe(VIMEO);
  });

  it('only a report about THIS frame counts: other origins, other directives and malformed values are ignored', () => {
    open(VIMEO);
    render(<Player api={mockPlayer()} />);
    violation('https://evil.test/x');
    violation('https://player.vimeo.com/video/76979871', 'script-src');
    violation('inline');
    violation('');
    expect(document.querySelector('iframe')).not.toBeNull();
    violation('https://player.vimeo.com/video/76979871', 'child-src');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('vimeoEmbed={false} shows the card at once, without trying the frame', () => {
    open(VIMEO);
    render(<Player api={mockPlayer()} vimeoEmbed={false} />);
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText('This Vimeo video cannot be played inside the room.')).toBeTruthy();
  });

  it('stops listening for CSP reports when the player goes away', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    open(VIMEO);
    const { unmount } = render(<Player api={mockPlayer()} />);
    const added = add.mock.calls.filter(([type]) => type === 'securitypolicyviolation');
    expect(added).toHaveLength(1);
    unmount();
    expect(remove.mock.calls.filter(([type, fn]) => type === 'securitypolicyviolation' && fn === added[0]?.[1])).toHaveLength(1);
  });
});

describe('Player: direct media', () => {
  it('plays a video through <video> with the address set as a property, controls, metadata preload and no autoplay attribute', () => {
    open(MP4);
    render(<Player api={mockPlayer()} />);
    const video = document.querySelector('video') as HTMLVideoElement;
    expect(video.getAttribute('src')).toBe(MP4);
    expect(video.controls).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
    expect(video.hasAttribute('autoplay')).toBe(false);
    expect(media.play).toHaveBeenCalledTimes(1);
    expect(screen.getByText('cdn.example.org')).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('plays an audio link through <audio> and calls it "Shared audio"', () => {
    open(MP3);
    render(<Player api={mockPlayer()} />);
    expect(document.querySelector('audio')?.getAttribute('src')).toBe(MP3);
    expect(screen.getByRole('region', { name: 'Shared audio' })).toBeTruthy();
  });

  it('autoplay blocked by the browser: a Play button waits for the click, and goes once playback starts', async () => {
    media = stubMedia(() => Promise.reject(new DOMException('blocked', 'NotAllowedError')));
    open(MP4);
    render(<Player api={mockPlayer()} />);
    const play = await screen.findByRole('button', { name: 'Play' });
    expect(screen.getByText('Your browser blocked automatic playback.')).toBeTruthy();
    media.play.mockImplementation(() => Promise.resolve());
    await userEvent.click(play);
    expect(media.play).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
  });

  it('a play() failure that is not the autoplay policy does not raise the Play prompt', async () => {
    media = stubMedia(() => Promise.reject(new DOMException('no source', 'NotSupportedError')));
    open(MP4);
    render(<Player api={mockPlayer()} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
  });

  it('a media error becomes a card with the link, never an exception', () => {
    open(MP4);
    render(<Player api={mockPlayer()} />);
    fireEvent.error(document.querySelector('video') as HTMLVideoElement);
    expect(document.querySelector('video')).toBeNull();
    expect(screen.getByText('This media could not be played.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the link' }).getAttribute('href')).toBe(MP4);
  });

  it('refuses what is not a safe https link: no element, no address loaded', () => {
    for (const url of ['http://cdn.example.org/a.mp4', 'https://127.0.0.1/a.mp4', 'https://u:p@cdn.example.org/a.mp4']) {
      collabStore.getState().setPlayer(url, 'bob', 'room');
      const { unmount } = render(<Player api={mockPlayer()} />);
      expect(document.querySelector('video, audio, iframe')).toBeNull();
      expect(screen.getByText('This link cannot be played here.')).toBeTruthy();
      unmount();
    }
  });

  it('renders the peer text as text: a markup-looking host or link is never HTML', () => {
    open('https://cdn.example.org/%3Cimg%20src=x%20onerror=alert(1)%3E.mp4');
    render(<Player api={mockPlayer()} />);
    expect(document.querySelector('img')).toBeNull();
  });

  it('releases the media when the player closes: paused, source removed, buffer dropped', () => {
    open(MP4);
    const { unmount } = render(<Player api={mockPlayer()} />);
    const video = document.querySelector('video') as HTMLVideoElement;
    unmount();
    expect(media.pause).toHaveBeenCalled();
    expect(video.hasAttribute('src')).toBe(false);
    expect(media.load).toHaveBeenCalled();
  });

  it('a new link replaces the element (fresh state, the old source released)', () => {
    open(MP4);
    render(<Player api={mockPlayer()} />);
    const first = document.querySelector('video') as HTMLVideoElement;
    fireEvent.error(first);
    open('https://cdn.example.org/b.mp4');
    const second = document.querySelector('video') as HTMLVideoElement;
    expect(second).not.toBe(first);
    expect(second.getAttribute('src')).toBe('https://cdn.example.org/b.mp4');
    expect(screen.queryByText('This media could not be played.')).toBeNull();
  });
});

describe('Player: closing', () => {
  it('a room player offers "Hide for me" (local) and "Close for everyone" (player.close)', async () => {
    const api = mockPlayer();
    open(MP4);
    render(<Player api={api} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide for me' }));
    expect(api.dismiss).toHaveBeenCalledTimes(1);
    expect(api.close).not.toHaveBeenCalled();
    expect(collabStore.getState().player.open).toBe(false);
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('"Close for everyone" sends player.close once even on a double click, and a refusal is a localised toast that keeps the player', async () => {
    let finish!: (v: { ok: false; code: string }) => void;
    const api = mockPlayer();
    api.close.mockImplementation(() => new Promise((res) => { finish = res; }));
    open(MP4);
    render(<Player api={api} />);
    const button = screen.getByRole('button', { name: 'Close for everyone' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.close).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ok: false, code: 'rate.limited' });
      await Promise.resolve();
    });
    expect(toastTexts()).toHaveLength(1);
    expect(collabStore.getState().player.open).toBe(true);
    expect(screen.getByRole('button', { name: 'Close for everyone' }).hasAttribute('disabled')).toBe(false);
  });

  it('what was shared with this peer alone has only "Close player"', async () => {
    const api = mockPlayer();
    open(MP4, 'bob', 'private');
    render(<Player api={api} />);
    expect(screen.queryByRole('button', { name: 'Close for everyone' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Close player' }));
    expect(api.dismiss).toHaveBeenCalledTimes(1);
    expect(api.close).not.toHaveBeenCalled();
  });

  it('Escape inside the player hides it for the participant', async () => {
    const api = mockPlayer();
    open(MP4);
    render(<Player api={api} />);
    screen.getByRole('button', { name: 'Hide for me' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(api.dismiss).toHaveBeenCalledTimes(1);
  });

  it('every control is reachable by keyboard in a sensible order', async () => {
    open(MP4);
    render(<Player api={mockPlayer()} />);
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe('Hide for me');
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe('Close for everyone');
  });
});
