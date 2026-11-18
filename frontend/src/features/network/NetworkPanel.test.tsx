import { Component, type ReactNode } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { registerNetworkPanel, type PeerStats } from '../../app/services';
import { peersStore } from '../../store/peersStore';
import { peerInfo } from '../../store/testing';
import { Graph, segments } from './Graphs';
import { NetworkPanel } from './NetworkPanel';

const STATS: PeerStats = { grade: 'good', bitrateInKbps: 1500, bitrateOutKbps: 300, lossPct: 0.5, jitterMs: 12, fps: 30, width: 1280, height: 720, limitation: 'none', codec: 'VP8', rttMs: 40 };
const NULLS: PeerStats = { grade: 'unknown', bitrateInKbps: null, bitrateOutKbps: null, lossPct: null, jitterMs: null, fps: null, width: null, height: null, limitation: null, codec: null, rttMs: null };

const seed = (names: string[] = ['Ada']) => {
  act(() => {
    peersStore.getState().setPeers(peerInfo('me'), names.map((n, i) => peerInfo(`p${String(i)}`, { displayName: n })));
  });
};

let sink: Mock<(visible: boolean) => void>;
beforeEach(() => {
  sink = vi.fn<(visible: boolean) => void>();
  registerNetworkPanel(sink);
  sink.mockClear();
});
afterEach(() => {
  cleanup();
  registerNetworkPanel(null);
  act(() => { peersStore.getState().reset(); });
});

describe('NetworkPanel', () => {
  it('tells the sampler it is visible on mount and hidden on unmount', () => {
    const { unmount } = render(<NetworkPanel />);
    expect(sink.mock.calls).toEqual([[true]]);
    unmount();
    expect(sink.mock.calls).toEqual([[true], [false]]);
  });

  it('follows the open prop and renders nothing while closed', () => {
    const { rerender, container } = render(<NetworkPanel open={false} />);
    expect(sink).not.toHaveBeenCalled();
    expect(container.firstChild).toBeNull();
    rerender(<NetworkPanel open />);
    expect(sink).toHaveBeenLastCalledWith(true);
    rerender(<NetworkPanel open={false} />);
    expect(sink).toHaveBeenLastCalledWith(false);
  });

  it('hides the sampler even when a sibling throws and an error boundary unmounts the panel', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() { return { failed: true }; }
      override render() { return this.state.failed ? <p>failed</p> : this.props.children; }
    }
    let explode = false;
    const Bomb = (): ReactNode => { if (explode) throw new Error('boom'); return null; };
    const tree = <Boundary><NetworkPanel /><Bomb /></Boundary>;
    const { rerender } = render(tree);
    expect(sink.mock.calls.at(-1)).toEqual([true]);
    explode = true;
    rerender(<Boundary><NetworkPanel /><Bomb key="x" /></Boundary>);
    spy.mockRestore();
    expect(screen.getByText('failed')).toBeTruthy();
    expect(sink.mock.calls.at(-1)).toEqual([false]);
  });

  it('shows the figures with units, the direct path and a textual grade', () => {
    seed();
    act(() => { peersStore.getState().setPeerPath('p0', 'direct', 40); });
    render(<NetworkPanel />);
    act(() => { peersStore.getState().setPeerStats('p0', STATS); });
    const card = screen.getByRole('heading', { name: 'Ada' }).closest('li') ?? document.body;
    const q = within(card);
    expect(q.getByText('1.5 Mbps')).toBeTruthy();
    expect(q.getByText('300 kbps')).toBeTruthy();
    expect(q.getByText('0.5 %')).toBeTruthy();
    expect(q.getAllByText('40 ms').length).toBeGreaterThan(0);
    expect(q.getByText('12 ms')).toBeTruthy();
    expect(q.getByText(/1,280×720 @ 30 fps/)).toBeTruthy();
    expect(q.getByText('VP8')).toBeTruthy();
    expect(card.textContent).toContain('Path: Direct');
    expect(card.textContent).toContain('Quality: Good');
    expect(card.querySelector('.netp__badge--direct')).not.toBeNull();
    expect(card.querySelector('.netp__badge--relayed')).toBeNull();
  });

  it('marks a relayed path with its own class', () => {
    seed();
    act(() => { peersStore.getState().setPeerPath('p0', 'relayed', 90); });
    render(<NetworkPanel />);
    expect(document.querySelector('.netp__badge--relayed')?.textContent).toContain('Relay');
  });

  it('shows unknown values as a dash, never NaN', () => {
    seed();
    render(<NetworkPanel />);
    act(() => { peersStore.getState().setPeerStats('p0', NULLS); });
    const card = screen.getByRole('heading', { name: 'Ada' }).closest('li') ?? document.body;
    expect(card.textContent).not.toMatch(/NaN|undefined|Infinity/);
    expect(within(card).getAllByText('—').length).toBeGreaterThanOrEqual(8);
    expect(card.textContent).toContain('Quality: Unknown');
  });

  it('shows the waiting text before the first sample and the empty state without peers', () => {
    seed();
    render(<NetworkPanel />);
    expect(screen.getByText('Waiting for the first sample…')).toBeTruthy();
    act(() => { peersStore.getState().reset(); });
    expect(screen.getByText('No other participants yet.')).toBeTruthy();
  });

  it('hides the drawing from assistive technology and gives the same data as text', () => {
    seed();
    render(<NetworkPanel />);
    act(() => { peersStore.getState().setPeerStats('p0', STATS); });
    const svg = document.querySelector('svg');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getAllByText(/min 300 kbps, avg 300 kbps, max 300 kbps/).length).toBeGreaterThan(0);
  });

  it('grows the history per sample and drops it when the peer leaves or the panel closes', () => {
    seed(['Ada', 'Bob']);
    const { rerender } = render(<NetworkPanel />);
    act(() => { peersStore.getState().setPeerStats('p0', STATS); });
    act(() => { peersStore.getState().setPeerStats('p0', { ...STATS, bitrateOutKbps: 900 }); });
    expect(screen.getAllByText(/min 300 kbps, avg 600 kbps, max 900 kbps/)).toHaveLength(1);
    act(() => { peersStore.getState().removePeer('p0'); });
    expect(screen.queryByRole('heading', { name: 'Ada' })).toBeNull();
    // a peer re-joining under the same id starts a new history
    act(() => { peersStore.getState().upsertPeer(peerInfo('p0', { displayName: 'Ada' })); });
    expect(document.querySelectorAll('svg')).toHaveLength(0);
    act(() => { peersStore.getState().setPeerStats('p0', STATS); });
    act(() => { peersStore.getState().setPeerStats('p0', { ...STATS, bitrateOutKbps: 900 }); });
    rerender(<NetworkPanel open={false} />);
    rerender(<NetworkPanel open />);
    // only the current sample survives the close: the earlier ones were dropped
    expect(screen.getAllByText(/min 900 kbps, avg 900 kbps, max 900 kbps/)).toHaveLength(1);
  });

  it('shows a hostile name as text', () => {
    seed(['<img src=x onerror=alert(1)>']);
    const { container } = render(<NetworkPanel />);
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('segments', () => {
  it('breaks the line at unknown samples and keeps points inside the box', () => {
    const s = segments([1, 2, null, 4], 4, 4);
    expect(s).toHaveLength(2);
    expect(s[0]?.split(' ')).toHaveLength(2);
    for (const pt of s.join(' ').split(' ')) {
      const [x, y] = pt.split(',').map(Number) as [number, number];
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(56);
    }
    expect(segments([null, null], 4, 0)).toEqual([]);
  });
});

describe('NetworkPanel (several instances, time axis)', () => {
  it('keeps the sampler on while one of two panels is open', () => {
    const a = render(<NetworkPanel />);
    const b = render(<NetworkPanel />);
    expect(sink.mock.calls).toEqual([[true]]);
    a.unmount();
    expect(sink.mock.calls).toEqual([[true]]);
    b.unmount();
    expect(sink.mock.calls).toEqual([[true], [false]]);
  });

  it('records flat stretches with a clock tick and clears the interval on close', () => {
    const fns: (() => void)[] = [];
    const cleared: unknown[] = [];
    const timers = { setInterval: (fn: () => void) => { fns.push(fn); return fns.length; }, clearInterval: (h: unknown) => { cleared.push(h); } };
    seed();
    const { unmount } = render(<NetworkPanel timers={timers} />);
    act(() => { peersStore.getState().setPeerStats('p0', STATS); });
    act(() => { fns[0]?.(); });
    act(() => { fns[0]?.(); });
    expect(screen.getAllByText(/min 1\.5 Mbps/).length).toBeGreaterThan(0);
    expect(document.querySelectorAll('polyline').length).toBeGreaterThan(0);
    unmount();
    expect(cleared).toEqual([1]);
  });
});

describe('Graph with hostile values', () => {
  const rnd = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const pool: unknown[] = [NaN, Infinity, -Infinity, -5, 0, 1e308, -1e308, 'x', null, undefined, {}, 3, 7];
  it('never emits NaN or out-of-box coordinates', () => {
    const r = rnd(7);
    for (let round = 0; round < 200; round++) {
      const values = Array.from({ length: Math.floor(r() * 90) }, () => pool[Math.floor(r() * pool.length)]);
      const max = pool[Math.floor(r() * pool.length)] as number;
      for (const seg of segments(values, 60, max)) {
        expect(seg).not.toMatch(/NaN|Infinity|undefined/);
        for (const pt of seg.split(' ')) {
          const [x, y] = pt.split(',').map(Number) as [number, number];
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThanOrEqual(240);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThanOrEqual(56);
        }
      }
    }
  });
  it('clamps negatives to the baseline and draws a lone point as a dot', () => {
    expect(segments([-9, 4], 2, 4)).toEqual(['0.0,56.0 240.0,0.0']);
    const { container } = render(<Graph title="t" slots={60} format={String} series={[{ id: 'a', label: 'A', tone: 'in', values: [null, 5, null] as never }]} />);
    expect(container.querySelectorAll('circle')).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/NaN/);
  });
});
