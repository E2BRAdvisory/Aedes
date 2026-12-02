import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { announcer } from '../../ui';
import { Grid } from './Grid';
import { computeGrid, ratioValue } from './layout';
import type { MediaUnlockRegistry } from './media';
import { fakeStream, installMediaStubs } from './testing';
import { tileProbe, VideoTile } from './VideoTile';

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  disconnected = false;
  constructor(private readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  fire(width: number, height: number): void {
    this.cb([{ contentRect: { width, height } } as ResizeObserverEntry], this);
  }
}

let stubs: ReturnType<typeof installMediaStubs>;
let box = { width: 1600, height: 900 };

beforeEach(() => {
  stubs = installMediaStubs();
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  box = { width: 1600, height: 900 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...box, x: 0, y: 0, top: 0, left: 0, right: box.width, bottom: box.height, toJSON: () => ({}) }));
  peersStore.getState().reset();
  mediaStore.getState().reset();
  uiStore.getState().resetRoom();
  settingsStore.getState().resetAll();
  settingsStore.getState().set('participantView', 'auto');
  announcer.clear();
});

afterEach(() => {
  cleanup();
  stubs.restore();
  tileProbe.onCommit = null;
});

function join(others: string[], self = 'self'): void {
  peersStore.getState().setPeers(
    peerInfo(self, { displayName: 'Me' }),
    others.map((id, i) => peerInfo(id, { displayName: `Peer ${id}`, joinedAt: 10 + i })),
  );
}

const tiles = () => [...document.querySelectorAll<HTMLElement>('[data-sp-tile]')];
const tile = (id: string) => document.querySelector<HTMLElement>(`[data-tile-id="${id}"]`) as HTMLElement;
const root = () => screen.getByTestId('sp-root');
const act0 = (fn: () => void) => {
  act(fn);
};

describe('Spatium Grid: layout', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('lays out %i participants with the computed columns', (n) => {
    join(Array.from({ length: n - 1 }, (_, i) => `p${i}`));
    render(<Grid />);
    expect(tiles()).toHaveLength(n);
    const expected = computeGrid(n, 1600, 900, ratioValue('16:9'));
    expect(root().style.getPropertyValue('--sp-cols')).toBe(String(expected.cols));
    expect(root().style.getPropertyValue('--sp-rows')).toBe(String(expected.rows));
    expect(root().style.getPropertyValue('--sp-tile-w')).toBe(`${expected.tileWidth}px`);
    expect(root().dataset['mode']).toBe('grid');
  });

  it('is not text for an in-page translator: the Spatium carries translate="no" (names of participants)', () => {
    join(['a']);
    render(<Grid />);
    expect(screen.getByTestId('sp-root').getAttribute('translate')).toBe('no');
  });

  it('drives the grid through the CSSOM only: no style attribute on tiles or in the markup the components render', () => {
    join(['a', 'b']);
    render(<Grid />);
    expect(document.querySelectorAll('[style]')).toHaveLength(1); // the root, whose custom properties are set from an effect
    expect(root().getAttribute('style')).toMatch(/^(--sp-[a-z-]+: [^;]+;\s*)+$/);
  });

  it('re-lays out when the box is resized and disconnects the ResizeObserver on unmount', () => {
    join(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    const { unmount } = render(<Grid />);
    const before = root().style.getPropertyValue('--sp-cols');
    const observer = FakeResizeObserver.instances.at(-1);
    expect(observer).toBeDefined();
    act0(() => {
      observer?.fire(390, 700);
    });
    expect(root().style.getPropertyValue('--sp-cols')).toBe(String(computeGrid(8, 390, 700, ratioValue('16:9')).cols));
    expect(root().style.getPropertyValue('--sp-cols')).not.toBe(before);
    unmount();
    expect(FakeResizeObserver.instances.every((o) => o.disconnected)).toBe(true);
  });

  it('follows aspect ratio and object-fit from the settings', () => {
    join(['a']);
    render(<Grid />);
    expect(root().dataset['ratio']).toBe('16:9');
    expect(root().dataset['fit']).toBe('cover');
    act0(() => {
      settingsStore.getState().set('aspectRatio', '1:1');
      settingsStore.getState().set('videoObjectFit', 'contain');
    });
    expect(root().dataset['ratio']).toBe('1:1');
    expect(root().dataset['fit']).toBe('contain');
    expect(root().style.getPropertyValue('--sp-cols')).toBe(String(computeGrid(2, 1600, 900, 1).cols));
  });

  it('puts a peer screen in its own tile and spotlights it with the others in a strip', () => {
    join(['a', 'b']);
    render(<Grid />);
    expect(root().dataset['mode']).toBe('grid');
    act0(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    expect(tiles()).toHaveLength(4);
    expect(root().dataset['mode']).toBe('stage');
    expect(root().querySelector('.sp-stage [data-tile-id="a:screen"]')).not.toBeNull();
    expect(root().querySelectorAll('.sp-strip [data-sp-tile]')).toHaveLength(3);
    act0(() => {
      peersStore.getState().setPeerStream('a', 'screen', null);
    });
    expect(root().dataset['mode']).toBe('grid');
    expect(tiles()).toHaveLength(3);
  });

  it('draws the screen overlay (P4-T19 mount point of the annotations) over shared-screen tiles only, with the owner in the tile', () => {
    join(['a', 'b']);
    const overlay = vi.fn((t: { id: string; peerId: string }) => <div data-testid="ov" data-owner={t.peerId} data-tile={t.id} />);
    render(<Grid screenOverlay={overlay} />);
    expect(screen.queryByTestId('ov')).toBeNull(); // nobody shares: no overlay on the camera tiles
    act0(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('scr'));
      peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    const ov = screen.getByTestId('ov');
    expect(ov.dataset['owner']).toBe('a');
    expect(ov.dataset['tile']).toBe('a:screen');
    expect(ov.closest('[data-tile-id="a:screen"]')).not.toBeNull(); // inside the screen tile, over its video
    expect(screen.getAllByTestId('ov')).toHaveLength(1);
  });

  it('D-1: a pre-negotiated screen stream that nobody shares draws no tile, no overlay, no audio sink; a share draws it, the stop removes it', () => {
    join(['a', 'b']);
    const overlay = vi.fn((t: { id: string }) => <div data-testid="ov" data-tile={t.id} />);
    render(<Grid screenOverlay={overlay} />);
    // the transceiver delivers its stream when the pair connects, with nobody sharing (status.screen is false)
    act0(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('phantom'));
    });
    expect(tiles()).toHaveLength(3); // the three cameras (self, a, b): no "(screen)" tile
    expect(tile('a:screen')).toBeNull();
    expect(root().dataset['mode']).toBe('grid');
    expect(screen.queryByTestId('ov')).toBeNull(); // nothing to annotate
    expect(screen.queryAllByTestId('sp-audio')).toHaveLength(0);
    // a share
    act0(() => {
      peersStore.getState().setPeerStatus('a', { screen: true });
    });
    expect(tile('a:screen')).not.toBeNull();
    expect(root().dataset['mode']).toBe('stage');
    expect(screen.getAllByTestId('ov')).toHaveLength(1);
    // the stop: the transceiver keeps its (now frozen) stream, the tile and the overlay go
    act0(() => {
      peersStore.getState().setPeerStatus('a', { screen: false });
    });
    expect(tile('a:screen')).toBeNull();
    expect(root().dataset['mode']).toBe('grid');
    expect(screen.queryByTestId('ov')).toBeNull();
    expect(peersStore.getState().peers.get('a')?.streams.screen).toBeDefined(); // the reference is core's, the UI does not show it
    // and the same stream is the picture of the next share
    act0(() => {
      peersStore.getState().setPeerStatus('a', { screen: true });
    });
    expect(tile('a:screen')).not.toBeNull();
  });

  it('D-1: a VideoTile mounted alone on a screen tile whose peer does not share (stream present, status.screen false) shows no video', () => {
    join(['a']);
    peersStore.getState().setPeerStream('a', 'screen', fakeStream('phantom'));
    const overlay = <div data-testid="ov" />;
    const { container, rerender } = render(<VideoTile tile={{ id: 'a:screen', peerId: 'a', kind: 'screen', self: false }} pinned={false} onPin={() => undefined} overlay={overlay} />);
    expect(container.querySelector('video')).toBeNull();
    expect(screen.queryByTestId('ov')).toBeNull();
    expect(container.querySelector('[data-tile-id="a:screen"]')).toBeNull();
    act0(() => {
      peersStore.getState().setPeerStatus('a', { screen: true });
    });
    rerender(<VideoTile tile={{ id: 'a:screen', peerId: 'a', kind: 'screen', self: false }} pinned={false} onPin={() => undefined} overlay={overlay} />);
    expect(container.querySelector('video')).not.toBeNull(); // the share draws it
    expect(screen.getByTestId('ov')).toBeDefined();
  });

  it('shows our own screen as a tile too', () => {
    join(['a']);
    render(<Grid />);
    act0(() => {
      mediaStore.getState().setLocalTrack('screen', fakeStream('mine'), true);
    });
    expect(tile('self:screen')).not.toBeNull();
    expect(tile('self:screen').getAttribute('aria-label')).toBe('Me (you, screen)');
  });

  it('speaker view follows the active speaker and remembers the last one', () => {
    settingsStore.getState().set('participantView', 'speaker');
    join(['a', 'b']);
    render(<Grid />);
    expect(root().querySelector('.sp-stage [data-tile-id="a:cam"]')).not.toBeNull();
    act0(() => {
      peersStore.getState().setSpeaking('b', true, 0.5);
    });
    expect(root().querySelector('.sp-stage [data-tile-id="b:cam"]')).not.toBeNull();
    act0(() => {
      peersStore.getState().setSpeaking('b', false, 0);
    });
    expect(root().querySelector('.sp-stage [data-tile-id="b:cam"]')).not.toBeNull();
    act0(() => {
      peersStore.getState().removePeer('b');
    });
    expect(root().querySelector('.sp-stage [data-tile-id="a:cam"]')).not.toBeNull();
  });
});

describe('Spatium Grid: active speaker hysteresis', () => {
  const staged = () => root().querySelector('.sp-stage [data-tile-id]')?.getAttribute('data-tile-id');

  it('keeps the current speaker while they talk, switches when they fall silent and another is talking, newest first', () => {
    settingsStore.getState().set('participantView', 'speaker');
    join(['a', 'b', 'c']);
    render(<Grid />);
    const speak = (id: string, on: boolean) => {
      act0(() => {
        peersStore.getState().setSpeaking(id, on, on ? 0.5 : 0);
      });
    };
    speak('c', true);
    expect(staged()).toBe('c:cam');
    speak('a', true); // a starts while c is talking: no jump, even though a sorts first
    speak('b', true);
    expect(staged()).toBe('c:cam');
    speak('c', false); // c is silent, a and b talk: the most recent starter (b) takes the stage
    expect(staged()).toBe('b:cam');
    speak('b', false); // a is still talking
    expect(staged()).toBe('a:cam');
    speak('a', false); // nobody talks: the last speaker stays
    expect(staged()).toBe('a:cam');
  });

  it('audio-level updates do not re-render the grid or move the stage', () => {
    settingsStore.getState().set('participantView', 'speaker');
    join(['a', 'b']);
    render(<Grid />);
    act0(() => {
      peersStore.getState().setSpeaking('b', true, 0.2);
    });
    const commits: string[] = [];
    tileProbe.onCommit = (id) => commits.push(id);
    act0(() => {
      for (let i = 0; i < 20; i++) peersStore.getState().setSpeaking('b', true, i / 20);
    });
    expect(commits).toEqual([]);
    expect(staged()).toBe('b:cam');
  });
});

describe('Spatium Grid: pin', () => {
  it('pins and unpins through the tile menu; the pinned tile becomes the stage', async () => {
    const user = userEvent.setup();
    join(['a', 'b']);
    render(<Grid />);
    await user.click(within(tile('b:cam')).getByRole('button', { name: 'Actions for Peer b' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    expect(uiStore.getState().pinnedTile).toBe('b:cam');
    expect(root().querySelector('.sp-stage [data-tile-id="b:cam"]')).not.toBeNull();
    expect(tile('b:cam').dataset['pinned']).toBe('true');
    expect(within(tile('b:cam')).getByTestId('sp-ind-pinned')).toBeDefined();

    await user.click(within(tile('b:cam')).getByRole('button', { name: 'Actions for Peer b' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Unpin' }));
    expect(uiStore.getState().pinnedTile).toBeNull();
    expect(root().dataset['mode']).toBe('grid');
  });

  it('drops a pin whose tile is gone (peer.left) instead of keeping stale state', () => {
    join(['a', 'b']);
    render(<Grid />);
    act0(() => {
      uiStore.getState().pin('b:cam');
    });
    expect(root().dataset['mode']).toBe('stage');
    act0(() => {
      peersStore.getState().removePeer('b');
    });
    expect(uiStore.getState().pinnedTile).toBeNull();
    expect(root().dataset['mode']).toBe('grid');
  });

  it('appends the menu entries other features provide (shell extension point)', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const extra = [{ id: 'kick', label: 'Remove from room', onSelect, tone: 'danger' as const }];
    join(['a']);
    render(<Grid tileMenuItems={(t) => (t.self ? undefined : extra)} />);
    expect(within(tile('self:cam')).getByRole('button', { name: 'Actions for Me' })).toBeDefined();
    await user.click(within(tile('a:cam')).getByRole('button', { name: 'Actions for Peer a' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from room' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('Spatium Grid: tile states', () => {
  it('shows muted, camera off, hand and presenter as text and icon, and exposes them to assistive technology', () => {
    peersStore.getState().setPeers(peerInfo('self', { displayName: 'Me' }), [
      peerInfo('a', {
        displayName: 'Ada',
        role: 'presenter',
        media: { hasAudio: true, hasVideo: true, audio: false, video: false, screen: false, hand: true, rec: false, privacy: false },
      }),
    ]);
    render(<Grid />);
    const t = tile('a:cam');
    expect(t.getAttribute('aria-label')).toBe('Ada');
    expect(within(t).getByTestId('sp-badge-role').textContent).toBe('Presenter');
    expect(within(t).getByTestId('sp-ind-muted').textContent).toBe('Microphone muted');
    expect(within(t).getByTestId('sp-ind-camoff').textContent).toBe('Camera off');
    expect(within(t).getByTestId('sp-ind-hand').textContent).toBe('Hand raised');
    const description = document.getElementById(t.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toBe('Presenter, Microphone muted, Camera off, Hand raised');
    expect(within(t).getByTestId('sp-avatar')).toBeDefined();
  });

  it('marks a host and a sharing peer; a live camera has no avatar fallback', () => {
    join(['a']);
    peersStore.getState().applyChanges('a', { role: 'host', media: { audio: true, video: true, screen: true } });
    peersStore.getState().setPeerStream('a', 'cam', fakeStream('cam'));
    render(<Grid />);
    const t = tile('a:cam');
    expect(within(t).getByTestId('sp-badge-role').textContent).toBe('Host');
    expect(within(t).getByTestId('sp-ind-screen')).toBeDefined();
    expect(within(t).queryByTestId('sp-avatar')).toBeNull();
    expect(within(t).queryByTestId('sp-ind-muted')).toBeNull();
  });

  it('marks the active speaker without altering the tile (ring is an overlay) and with a text indicator', () => {
    join(['a']);
    render(<Grid />);
    expect(tile('a:cam').dataset['speaking']).toBe('false');
    act0(() => {
      peersStore.getState().setSpeaking('a', true, 0.7);
    });
    expect(tile('a:cam').dataset['speaking']).toBe('true');
    expect(within(tile('a:cam')).getByTestId('sp-ind-speaking').textContent).toBe('Speaking');
    expect(tile('a:cam').getAttribute('style')).toBeNull();
  });

  it('own tile shows the speaking ring and indicator', () => {
    join(['a']);
    render(<Grid />);
    expect(tile('self:cam').dataset['speaking']).toBe('false');
    act0(() => {
      peersStore.getState().setSpeaking('self', true, 0.6);
    });
    expect(tile('self:cam').dataset['speaking']).toBe('true');
    expect(within(tile('self:cam')).getByTestId('sp-ind-speaking')).toBeDefined();
    expect(tile('a:cam').dataset['speaking']).toBe('false');
  });

  it('own tile: mic and camera state come from the local media, label says "you", video is muted and mirrored on request', () => {
    join(['a']);
    mediaStore.getState().setLocalTrack('cam', fakeStream('mycam'), true);
    mediaStore.getState().setLocalTrack('mic', fakeStream('mymic'), false);
    settingsStore.getState().set('mirrorSelfVideo', true);
    render(<Grid />);
    const mine = tile('self:cam');
    expect(mine.getAttribute('aria-label')).toBe('Me (you)');
    expect(within(mine).getByTestId('sp-ind-muted')).toBeDefined();
    const video = mine.querySelector('video') as HTMLVideoElement;
    expect(video.muted).toBe(true);
    expect(video.hasAttribute('playsinline')).toBe(true);
    expect(video.classList.contains('sp-video--mirror')).toBe(true);
    expect(tile('a:cam').querySelector('video')?.classList.contains('sp-video--mirror')).toBe(false);
    act0(() => {
      settingsStore.getState().set('mirrorSelfVideo', false);
    });
    expect(video.classList.contains('sp-video--mirror')).toBe(false);
  });

  it('renders a hostile display name as text only (name, label, announcement)', () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    peersStore.getState().setPeers(peerInfo('self', { displayName: 'Me' }), [peerInfo('a', { displayName: hostile })]);
    render(<Grid />);
    const t = tile('a:cam');
    expect(t.querySelector('.sp-tile__name')?.textContent).toBe(hostile);
    expect(t.getAttribute('aria-label')).toBe(hostile);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
    expect(t.querySelector('.sp-tile__name')?.getAttribute('dir')).toBe('auto');
  });

  it('never renders an unsafe avatar', () => {
    peersStore.getState().setPeers(peerInfo('self'), [peerInfo('a', { avatar: 'javascript:alert(1)' }), peerInfo('b', { avatar: 'https://example.org/b.png' })]);
    render(<Grid />);
    expect(tile('a:cam').querySelector('img')).toBeNull();
    expect(tile('b:cam').querySelector('img')?.getAttribute('src')).toBe('https://example.org/b.png');
  });
});

describe('Spatium Grid: connection state per tile', () => {
  const kindOf = (id: string) => within(tile(id)).getByTestId('sp-conn');

  it('direct = primary, relayed = warn (Ocra), failed = danger, others neutral; text always present', () => {
    join(['a']);
    render(<Grid />);
    expect(kindOf('a:cam').dataset['kind']).toBe('connecting');
    act0(() => {
      peersStore.getState().setPeerConnection('a', { ice: 'connected' });
      peersStore.getState().setPeerPath('a', 'direct', 23, 900);
    });
    expect(kindOf('a:cam').dataset['kind']).toBe('direct');
    expect(kindOf('a:cam').textContent).toContain('P2P');
    expect(within(tile('a:cam')).getByTestId('sp-conn-rtt').textContent).toBe('23 ms');
    act0(() => {
      peersStore.getState().setPeerPath('a', 'relayed', 80);
    });
    expect(kindOf('a:cam').dataset['kind']).toBe('relayed');
    expect(kindOf('a:cam').textContent).toContain('Relay');
    act0(() => {
      peersStore.getState().setPeerConnection('a', { ice: 'disconnected' });
    });
    expect(kindOf('a:cam').dataset['kind']).toBe('reconnecting');
    act0(() => {
      peersStore.getState().setPeerConnection('a', { ice: 'failed' });
    });
    expect(kindOf('a:cam').dataset['kind']).toBe('failed');
    expect(kindOf('a:cam').textContent).toContain('Connection failed');
    expect(announcer.getSnapshot().polite.message).toBe('Connection to Peer a failed');
  });

  it('own tile shows no connection badge', () => {
    join(['a']);
    render(<Grid />);
    expect(within(tile('self:cam')).queryByTestId('sp-conn')).toBeNull();
  });
});

describe('Spatium Grid: streams and cleanup', () => {
  it('attaches camera streams, plays them, and releases srcObject when the tile unmounts, without stopping tracks', () => {
    join(['a', 'b']);
    const cam = fakeStream('cam-a');
    peersStore.getState().setPeerStream('a', 'cam', cam);
    peersStore.getState().applyChanges('a', { media: { video: true } });
    render(<Grid />);
    const video = tile('a:cam').querySelector('video') as HTMLVideoElement;
    expect(video.srcObject).toBe(cam);
    expect(stubs.playSpy).toHaveBeenCalled();
    act0(() => {
      peersStore.getState().removePeer('a');
    });
    expect(video.srcObject).toBeNull();
    expect(cam.stopSpy).not.toHaveBeenCalled();
    expect(document.contains(video)).toBe(false);
  });

  it('keeps remote audio mounted (never interrupted) when switching between grid and stage', () => {
    join(['a']);
    const cam = fakeStream('cam-a');
    peersStore.getState().setPeerStream('a', 'cam', cam);
    render(<Grid />);
    act0(() => {
      peersStore.getState().setPeerStream('a', 'mic', fakeStream('mic-a'));
    });
    const before = document.querySelector('[data-testid="sp-audio"]');
    expect(before).not.toBeNull();
    act0(() => {
      uiStore.getState().pin('a:cam');
    });
    expect(root().dataset['mode']).toBe('stage');
    expect(document.querySelector('[data-testid="sp-audio"]')).toBe(before); // audio is outside the layout: never interrupted
  });

  it('plays remote microphone audio in an <audio> with per-peer x output volume, and releases it', () => {
    join(['a']);
    const mic = fakeStream('mic-a');
    peersStore.getState().setPeerStream('a', 'mic', mic);
    peersStore.getState().setLocalVolume('a', 0.5);
    settingsStore.getState().set('outputVolume', 0.8);
    const { unmount } = render(<Grid />);
    const audio = document.querySelector('audio') as HTMLAudioElement;
    expect(audio.srcObject).toBe(mic);
    expect(audio.volume).toBeCloseTo(0.4);
    act0(() => {
      peersStore.getState().setLocalVolume('a', 1);
    });
    expect(audio.volume).toBeCloseTo(0.8);
    unmount();
    expect(audio.srcObject).toBeNull();
    expect(mic.stopSpy).not.toHaveBeenCalled();
  });

  it('plays the audio of a shared screen even when the audio track arrives after the video (same stream object)', () => {
    join(['a']);
    const screen = fakeStream('scr', 0); // video only at first, as with ontrack video then audio
    peersStore.getState().setPeerStream('a', 'screen', screen);
    peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    const { unmount } = render(<Grid />);
    const audio = document.querySelector('audio') as HTMLAudioElement;
    expect(audio).not.toBeNull();
    expect(audio.srcObject).toBe(screen);
    act0(() => {
      screen.addAudio();
      peersStore.getState().setPeerStream('a', 'screen', screen); // same reference: the store does not change the stream
      peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    expect(document.querySelector('audio')).toBe(audio);
    expect(audio.srcObject).toBe(screen);
    act0(() => {
      screen.removeAudio();
    });
    act0(() => {
      screen.addAudio();
    });
    expect(document.querySelector('audio')).toBe(audio);
    expect(audio.srcObject).toBe(screen);
    unmount();
    expect(audio.srcObject).toBeNull();
  });

  it('hands autoplay-blocked media to the unlock registry', async () => {
    stubs.playSpy.mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));
    const registry: MediaUnlockRegistry = { register: vi.fn(() => () => undefined) };
    join(['a']);
    peersStore.getState().setPeerStream('a', 'mic', fakeStream('m'));
    render(<Grid mediaUnlock={registry} />);
    await vi.waitFor(() => {
      expect(registry.register).toHaveBeenCalledWith(document.querySelector('audio'));
    });
  });
});

describe('Spatium Grid: rendering cost', () => {
  it('audio-level, RTT and bitrate updates do not re-render tiles; a speaking change re-renders only that tile', () => {
    join(['a', 'b', 'c']);
    peersStore.getState().setPeerConnection('a', { ice: 'connected' });
    peersStore.getState().setPeerPath('a', 'direct', 20, 500);
    render(<Grid />);
    const commits: string[] = [];
    tileProbe.onCommit = (id) => commits.push(id);

    act0(() => {
      for (let i = 1; i <= 20; i++) peersStore.getState().setSpeaking('a', false, i / 20);
    });
    expect(commits).toEqual([]);

    act0(() => {
      for (let i = 1; i <= 10; i++) peersStore.getState().setPeerPath('a', 'direct', 20 + i, 500 + i);
    });
    expect(commits).toEqual([]);
    expect(within(tile('a:cam')).getByTestId('sp-conn-rtt').textContent).toBe('30 ms'); // the badge itself did update

    act0(() => {
      peersStore.getState().setSpeaking('b', true, 0.9);
    });
    expect(commits).toEqual(['b:cam']);
  });
});

describe('Spatium Grid: peers joining and leaving', () => {
  it('a peer joining or leaving re-renders only the new tile, never the remaining ones', () => {
    join(['a', 'b', 'c']);
    render(<Grid />);
    const commits: string[] = [];
    tileProbe.onCommit = (id) => commits.push(id);
    act0(() => {
      peersStore.getState().upsertPeer(peerInfo('d', { displayName: 'Peer d', joinedAt: 99 }));
    });
    expect(commits).toEqual(['d:cam']);
    expect(tiles()).toHaveLength(5);
    commits.length = 0;
    act0(() => {
      peersStore.getState().removePeer('b');
    });
    expect(commits).toEqual([]);
    expect(tiles()).toHaveLength(4);
  });
});

describe('Spatium Grid: keyboard and announcements', () => {
  it('tiles are focus stops and arrows / Home / End move between them', async () => {
    const user = userEvent.setup();
    join(['a', 'b']);
    render(<Grid />);
    const [first, second, third] = tiles();
    expect(first?.getAttribute('tabindex')).toBe('0');
    first?.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(second);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(third);
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(first);
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(third);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(first);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(third);
  });

  it('the grid is a named region', () => {
    join([]);
    render(<Grid />);
    expect(screen.getByRole('region', { name: 'Participants' })).toBe(root());
  });

  it('announces a remote screen share starting and stopping (polite), by name, even if the peer left', () => {
    join(['a']);
    render(<Grid />);
    act0(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('s'));
      peersStore.getState().setPeerStatus('a', { screen: true }); // a screen tile needs the signalled share, not only the stream
    });
    expect(announcer.getSnapshot().polite.message).toBe('Peer a started sharing their screen');
    act0(() => {
      peersStore.getState().removePeer('a');
    });
    expect(announcer.getSnapshot().polite.message).toBe('Peer a stopped sharing their screen');
    expect(announcer.getSnapshot().assertive.message).toBe('');
  });
});
