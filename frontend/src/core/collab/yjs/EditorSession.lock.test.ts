import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { FakeClock } from '../../webrtc/testing/FakePeerConnection';
import { EditorSession, META_WAIT_MS, type EditorSignals } from './EditorSession';
import { FakeYNet } from './testing/FakeYNet';

const sessions: EditorSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
});

function mk(net: FakeYNet, id: string, presenters: ReadonlySet<string>, clock: FakeClock, extra: { initialLocked?: boolean } = {}): EditorSession {
  const s = new EditorSession({
    transport: net.node(id),
    isPresenter: (p) => presenters.has(p),
    isLocalPresenter: () => presenters.has(id),
    hasPresenter: () => [...presenters].some((p) => p !== id),
    clock,
    ...extra,
  });
  sessions.push(s);
  return s;
}
const write = (s: EditorSession, t: string): void => {
  s.content.transact(() => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(t)]);
    s.fragment.push([p]);
  });
};
const text = (s: EditorSession): string => s.fragment.toJSON();

describe('the lock before its state is known', () => {
  it('a non-presenter channel that opens before the presenter cannot slip content in under an active lock', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const h = mk(net, 'H', presenters, clock);
    const g = mk(net, 'G', presenters, clock);
    const evil = mk(net, 'E', presenters, clock);
    write(evil, 'evil');
    write(h, 'official');
    h.setLocked(true);
    // the probe order: the guest's channel opens first, the presenter's later
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).not.toContain('evil'); // held, not applied
    expect(g.stats.content?.deferred).toBeGreaterThan(0);
    net.connect('G', 'H');
    net.flush();
    expect(g.state.locked).toBe(true);
    expect(text(g)).toContain('official');
    expect(text(g)).not.toContain('evil');
    expect(g.stats.content?.denied).toBeGreaterThan(0);
  });

  it('when the lock turns out to be off, the held content is applied', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    mk(net, 'H', presenters, clock);
    const g = mk(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    write(e, 'fine');
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).not.toContain('fine');
    net.connect('G', 'H');
    net.flush();
    expect(text(g)).toContain('fine');
  });

  it('a presenter that arrives after the timeout: what we knew applied, and later guest edits are refused', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const h = mk(net, 'H', presenters, clock);
    const g = mk(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    write(e, 'early');
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).not.toContain('early');
    clock.advance(META_WAIT_MS + 1);
    expect(text(g)).toContain('early'); // the wait is over: unlocked as far as we know
    h.setLocked(true);
    net.connect('G', 'H');
    net.flush();
    expect(g.state.locked).toBe(true);
    write(e, 'late');
    net.flush();
    expect(text(g)).not.toContain('late');
  });

  it('a lock already recorded at start applies at once, and a JSON lock from a presenter makes the state known', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const g = mk(net, 'G', presenters, clock, { initialLocked: true });
    const e = mk(net, 'E', presenters, clock);
    write(e, 'evil');
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).not.toContain('evil');
    expect(g.state.locked).toBe(true);
    expect(g.stats.content?.denied).toBeGreaterThan(0);
  });

  it('with no presenter in the room nothing waits, and the panel is told a lock cannot be verified', () => {
    const presenters = new Set<string>();
    const net = new FakeYNet();
    const clock = new FakeClock();
    const g = mk(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    expect(g.state.lockUnverified).toBe(false); // alone
    write(e, 'hello');
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).toContain('hello');
    expect(g.state.lockUnverified).toBe(true);
  });

  it('the held buffer is bounded; an overflow is healed by the resync after the state is known', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    mk(net, 'H', presenters, clock);
    const g = mk(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    net.connect('G', 'E');
    net.flush();
    for (let i = 0; i < 40; i++) write(e, `p${String(i)}`);
    net.flush();
    expect(g.stats.content?.deferred).toBeLessThanOrEqual(16);
    net.connect('G', 'H');
    net.flush();
    for (let i = 0; i < 4; i++) {
      clock.advance(1100);
      net.flush();
    }
    expect(text(g)).toBe(text(e));
  });
});

describe('oversized local change', () => {
  it('is undone, flagged for the panel for a while, and the document stays usable', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const g = mk(net, 'G', new Set(), clock);
    expect(g.state.localRejected).toBe(false);
    g.content.transact(() => {
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      p.insert(0, [t]);
      g.fragment.push([p]);
      t.insert(0, 'a'.repeat(4.5 * 1024 * 1024));
    });
    expect(g.state.localRejected).toBe(true);
    expect(g.fragment.toJSON()).not.toContain('aaaa');
    clock.advance(9000);
    expect(g.state.localRejected).toBe(false);
    write(g, 'ok');
    expect(text(g)).toContain('ok');
  });
});

describe('state known by a JSON lock, timers, undo stack, late lock', () => {
  function withSignals(net: FakeYNet, id: string, presenters: ReadonlySet<string>, clock: FakeClock): { s: EditorSession; lock: (p: string, l: boolean) => void } {
    let fn: (p: string, l: boolean) => void = () => undefined;
    const signals: EditorSignals = {
      onOpen: () => () => undefined,
      onLock: (f) => {
        fn = f;
        return () => undefined;
      },
      sendOpen: () => undefined,
      sendLock: () => undefined,
    };
    const s = new EditorSession({
      transport: net.node(id),
      signals,
      isPresenter: (p) => presenters.has(p),
      isLocalPresenter: () => presenters.has(id),
      hasPresenter: () => [...presenters].some((p) => p !== id),
      clock,
    });
    sessions.push(s);
    return { s, lock: (p, l) => { fn(p, l); } };
  }

  it('an editor.lock of a presenter makes the state known and releases the held content', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const { s: g, lock } = withSignals(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    write(e, 'held');
    net.connect('G', 'E');
    net.flush();
    expect(text(g)).not.toContain('held');
    lock('X', false); // not a presenter: nothing is known yet
    expect(text(g)).not.toContain('held');
    lock('H', false);
    expect(text(g)).toContain('held');
  });

  it('a lock from a presenter releases and refuses the held content when it is on', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const { s: g, lock } = withSignals(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    write(e, 'held');
    net.connect('G', 'E');
    net.flush();
    lock('H', true);
    expect(text(g)).not.toContain('held');
  });

  it('destroy leaves no timer behind (the wait for the lock state, the refusal notice)', () => {
    const net = new FakeYNet();
    const clock = new FakeClock();
    const g = mk(net, 'G', new Set(['H']), clock);
    expect(clock.pending).toBeGreaterThan(0);
    g.destroy();
    expect(clock.pending).toBe(0);
  });

  it('a refused change leaves nothing in the undo stack', () => {
    const net = new FakeYNet();
    const g = mk(net, 'G', new Set(), new FakeClock());
    g.content.transact(() => {
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      p.insert(0, [t]);
      g.fragment.push([p]);
      t.insert(0, 'a'.repeat(4.5 * 1024 * 1024));
    });
    expect(g.state.localRejected).toBe(true);
    expect(g.undoDepth).toBe(0);
  });

  it('a lock that arrives after the timeout applied content is flagged', () => {
    const presenters = new Set(['H']);
    const net = new FakeYNet();
    const clock = new FakeClock();
    const h = mk(net, 'H', presenters, clock);
    const g = mk(net, 'G', presenters, clock);
    const e = mk(net, 'E', presenters, clock);
    write(e, 'early');
    net.connect('G', 'E');
    net.flush();
    clock.advance(META_WAIT_MS + 1);
    expect(text(g)).toContain('early');
    expect(g.state.lockLate).toBe(false);
    h.setLocked(true);
    net.connect('G', 'H');
    net.flush();
    expect(g.state.locked).toBe(true);
    expect(g.state.lockLate).toBe(true);
  });
});
