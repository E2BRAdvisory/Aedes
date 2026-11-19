import { afterEach, describe, expect, it } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { CONTENT_DOC_ID, EditorSession, META_DOC_ID, type EditorSignals } from './EditorSession';
import { FakeYNet } from './testing/FakeYNet';

const presenters = new Set<string>();
const sessions: EditorSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
  presenters.clear();
});

function signalsFor(net: Map<string, SigHub>, id: string): { signals: EditorSignals; hub: SigHub } {
  const hub: SigHub = { open: new Set(), lock: new Set() };
  net.set(id, hub);
  return {
    hub,
    signals: {
      onOpen: (fn) => {
        hub.open.add(fn);
        return () => void hub.open.delete(fn);
      },
      onLock: (fn) => {
        hub.lock.add(fn);
        return () => void hub.lock.delete(fn);
      },
      sendOpen: () => {
        for (const [pid, h] of net) if (pid !== id) for (const f of h.open) f(id);
      },
      sendLock: (locked) => {
        for (const [pid, h] of net) if (pid !== id) for (const f of h.lock) f(id, locked);
      },
    },
  };
}
interface SigHub {
  open: Set<(p: string) => void>;
  lock: Set<(p: string, l: boolean) => void>;
}

function setup(net: FakeYNet, ids: string[]) {
  const sig = new Map<string, SigHub>();
  const opened: string[] = [];
  const map = new Map<string, EditorSession>();
  const out = {
    get: (id: string): EditorSession => {
      const v = map.get(id);
      if (v === undefined) throw new Error(`no session ${id}`);
      return v;
    },
  };
  for (const id of ids) {
    const { signals } = signalsFor(sig, id);
    const s = new EditorSession({
      transport: net.node(id),
      signals,
      isPresenter: (p) => presenters.has(p),
      isLocalPresenter: () => presenters.has(id),
      nameOf: (p) => p,
      onOpenRequested: () => void opened.push(id),
    });
    sessions.push(s);
    map.set(id, s);
  }
  return { out, opened, sig };
}

const text = (s: EditorSession): string => s.fragment.toJSON();
const write = (s: EditorSession, t: string): void => {
  s.content.transact(() => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(t)]);
    s.fragment.push([p]);
  });
};

describe('lock / open for everyone', () => {
  it('a presenter locks the editor: peers become read-only and drop non-presenter edits, the presenter keeps editing', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out } = setup(net, ['H', 'G', 'K']);
    const [h, g, k] = [out.get('H'), out.get('G'), out.get('K')];
    for (const [a, b] of [['H', 'G'], ['H', 'K'], ['G', 'K']] as const) net.connect(a, b);
    net.flush();
    write(g, 'guest-1');
    net.flush();
    expect(text(h)).toContain('guest-1');
    expect(h.setLocked(true)).toBe(true);
    net.flush();
    expect(g.state).toMatchObject({ locked: true, editable: false });
    expect(h.state).toMatchObject({ locked: true, editable: true });
    write(g, 'guest-2'); // a modified client edits anyway
    write(h, 'host-1');
    net.flush();
    expect(text(h)).not.toContain('guest-2');
    expect(text(k)).not.toContain('guest-2');
    expect(text(k)).toContain('host-1');
    expect(k.stats.content?.denied).toBeGreaterThan(0);
  });

  it('a non-presenter forging meta.locked / openForAll is ignored; the lock check is on the channel owner', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out, opened } = setup(net, ['H', 'G', 'X']);
    const h = out.get('H');
    for (const [a, b] of [['H', 'G'], ['H', 'X'], ['G', 'X']] as const) net.connect(a, b);
    net.flush();
    // X forges a meta doc in which locked=true and sends it as a step 2 and as an update
    const forged = new Y.Doc();
    forged.getMap('meta').set('locked', true);
    forged.getMap('meta').set('openForAll', true);
    const e = encoding.createEncoder();
    syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(forged));
    const upd = encoding.toUint8Array(e);
    net.node('H').inject('X', 'update', META_DOC_ID, upd);
    net.node('G').inject('X', 'update', META_DOC_ID, upd);
    const e2 = encoding.createEncoder();
    encoding.writeVarUint(e2, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(e2, Y.encodeStateAsUpdate(forged));
    net.node('G').inject('X', 'sync', META_DOC_ID, encoding.toUint8Array(e2));
    expect(h.state.locked).toBe(false);
    expect(out.get('G').state).toMatchObject({ locked: false, openForAll: false, editable: true });
    expect(out.get('G').stats.meta?.denied).toBeGreaterThanOrEqual(2);
    expect(opened).toEqual([]);
    // the same bytes from the presenter's channel do apply
    net.node('G').inject('H', 'update', META_DOC_ID, upd);
    expect(out.get('G').state.locked).toBe(true);
    expect(opened).toEqual(['G']);
    // JSON signals too: only presenters count
    const g = out.get('G');
    expect(g.setLocked(false)).toBe(false);
    expect(g.openForEveryone()).toBe(false);
  });

  it('JSON editor.lock / editor.open from a non-presenter are ignored', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out, opened, sig } = setup(net, ['H', 'G', 'X']);
    for (const f of sig.get('G')?.lock ?? []) f('X', true);
    for (const f of sig.get('G')?.open ?? []) f('X');
    expect(out.get('G').state.locked).toBe(false);
    expect(opened).toEqual([]);
    for (const f of sig.get('G')?.lock ?? []) f('H', true);
    for (const f of sig.get('G')?.open ?? []) f('H');
    expect(out.get('G').state.locked).toBe(true);
    expect(opened).toEqual(['G']);
  });

  it('a late joiner learns the lock from a presenter and gets the content', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out } = setup(net, ['H', 'G', 'L']);
    net.connect('H', 'G');
    net.flush();
    write(out.get('H'), 'doc');
    out.get('H').setLocked(true);
    net.flush();
    net.connect('H', 'L');
    net.connect('G', 'L');
    net.flush();
    expect(out.get('L').state.locked).toBe(true);
    expect(text(out.get('L'))).toContain('doc');
  });

  it('unlocking re-syncs, so an edit refused during the lock reconciles', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out } = setup(net, ['H', 'G']);
    const [h, g] = [out.get('H'), out.get('G')];
    net.connect('H', 'G');
    net.flush();
    h.setLocked(true);
    net.flush();
    write(g, 'mine');
    net.flush();
    expect(text(h)).not.toContain('mine');
    h.setLocked(false);
    net.flush();
    expect(text(h)).toContain('mine');
  });

  it('clear() empties the document for everyone, but not when locked for a guest', () => {
    presenters.add('H');
    const net = new FakeYNet();
    const { out } = setup(net, ['H', 'G']);
    const [h, g] = [out.get('H'), out.get('G')];
    net.connect('H', 'G');
    write(h, 'abc');
    net.flush();
    h.setLocked(true);
    net.flush();
    expect(g.clear()).toBe(false);
    expect(h.clear()).toBe(true);
    net.flush();
    expect(g.fragment.length).toBe(0);
  });
});

describe('lifecycle', () => {
  it('works without a transport (inert) and destroy releases everything', () => {
    const s = new EditorSession({ transport: null, isPresenter: () => false, isLocalPresenter: () => true });
    sessions.push(s);
    write(s, 'solo');
    expect(s.setLocked(true)).toBe(true);
    expect(s.state.locked).toBe(true); // the local meta write is observed
    s.destroy();
    expect(s.setLocked(false)).toBe(false);
    s.destroy();
  });

  it('destroy detaches the providers from the transport and announces the end of our awareness', () => {
    const net = new FakeYNet();
    const { out } = setup(net, ['A', 'B']);
    const [a, b] = [out.get('A'), out.get('B')];
    a.setLocalUser('A', 'Ann');
    net.connect('A', 'B');
    net.flush();
    expect(b.remoteEditors()).toBe(1);
    a.destroy();
    net.flush();
    expect(b.remoteEditors()).toBe(0);
    expect(net.node('A').frameHandlers.size).toBe(0);
    expect(net.node('A').eventHandlers.size).toBe(0);
  });

  it('peerLeft clears the awareness of the leaver', () => {
    const net = new FakeYNet();
    const { out } = setup(net, ['A', 'B']);
    const [a, b] = [out.get('A'), out.get('B')];
    b.setLocalUser('B', 'Bob');
    net.connect('A', 'B');
    net.flush();
    expect(a.remoteEditors()).toBe(1);
    a.peerLeft('B');
    expect(a.remoteEditors()).toBe(0);
  });

  it('uses the two docIds of the spec', () => {
    expect([CONTENT_DOC_ID, META_DOC_ID]).toEqual(['editor', 'editor-meta']);
  });
});
