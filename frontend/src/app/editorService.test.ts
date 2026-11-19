import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import type { DataChannelMux } from '../core/webrtc/DataChannelMux';
import { collabStore } from '../store/collabStore';
import { peersStore } from '../store/peersStore';
import { peerInfo } from '../store/testing';
import { bindEditor, disposeEditorSession, getEditorSession, isSafeEditorLink, loadEditorSession } from './services';

type Fn = (peerId: string, m: unknown) => void;
class FakeMux {
  readonly handlers = new Map<string, Set<Fn>>();
  readonly broadcasts: unknown[] = [];
  on(t: string, fn: Fn): () => void {
    const set = this.handlers.get(t) ?? new Set<Fn>();
    this.handlers.set(t, set);
    set.add(fn);
    return () => void set.delete(fn);
  }
  broadcast(m: unknown): Promise<Map<string, null>> {
    this.broadcasts.push(m);
    return Promise.resolve(new Map<string, null>());
  }
  sendYjs(): Promise<void> {
    return Promise.reject(new Error('not_open'));
  }
  onYjs(): () => void {
    return () => undefined;
  }
  onEvent(): () => void {
    return () => undefined;
  }
  openPeers(): string[] {
    return [];
  }
  emit(t: string, peerId: string, m: unknown): void {
    for (const f of [...(this.handlers.get(t) ?? [])]) f(peerId, m);
  }
  listeners(): number {
    let n = 0;
    for (const s of this.handlers.values()) n += s.size;
    return n;
  }
}

let bus: EventBus;
let mux: FakeMux;
beforeEach(() => {
  peersStore.getState().reset();
  collabStore.getState().reset();
  bus = createEventBus();
  mux = new FakeMux();
  peersStore.getState().setPeers(peerInfo('me', { role: 'guest' }), [peerInfo('H', { role: 'host' }), peerInfo('G', { role: 'guest' })]);
});
afterEach(() => {
  disposeEditorSession();
});

describe('editor facade (P5-T07)', () => {
  it('creates one session on demand, shared by concurrent callers, and none before', async () => {
    expect(getEditorSession()).toBeNull();
    const [a, b] = await Promise.all([loadEditorSession(), loadEditorSession()]);
    expect(a).toBe(b);
    expect(getEditorSession()).toBe(a);
    disposeEditorSession();
    expect(getEditorSession()).toBeNull();
    // after a dispose, a new one is a new session
    expect(await loadEditorSession()).not.toBe(a);
  });

  it('a load that is overtaken by a dispose does not leave a session behind', async () => {
    const pending = loadEditorSession();
    disposeEditorSession();
    await expect(pending).rejects.toThrow('editor_session_cancelled');
    expect(getEditorSession()).toBeNull();
  });

  it('a load overtaken by a dispose raises no unhandled rejection (nobody awaits it)', async () => {
    const seen: unknown[] = [];
    const on = (e: unknown): void => void seen.push(e);
    process.on('unhandledRejection', on);
    try {
      void loadEditorSession().catch(() => undefined); // the one caller is a component that already left
      void loadEditorSession(); // a second, forgotten caller
      disposeEditorSession();
      await new Promise((r) => setTimeout(r, 30));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
    }
  });

  it('wires the mux: presenters come from peersStore, editor.open / editor.lock only count from presenters', async () => {
    const unbind = bindEditor(mux as unknown as DataChannelMux, bus);
    const session = await loadEditorSession();
    mux.emit('editor.open', 'G', { t: 'editor.open' });
    expect(collabStore.getState().editor.open).toBe(false);
    mux.emit('editor.lock', 'G', { t: 'editor.lock', locked: true });
    expect(session.state.locked).toBe(false);
    expect(collabStore.getState().editor.locked).toBe(false);
    mux.emit('editor.open', 'H', { t: 'editor.open' });
    expect(collabStore.getState().editor).toMatchObject({ open: true, openForAll: true });
    mux.emit('editor.lock', 'H', { t: 'editor.lock', locked: true });
    expect(session.state).toMatchObject({ locked: true, editable: false });
    expect(collabStore.getState().editor.locked).toBe(true);
    unbind();
  });

  it('a promotion changes what the local user may do, without a new session', async () => {
    bindEditor(mux as unknown as DataChannelMux, bus);
    const session = await loadEditorSession();
    mux.emit('editor.lock', 'H', { t: 'editor.lock', locked: true });
    expect(session.state.editable).toBe(false);
    peersStore.getState().applyChanges('me', { role: 'presenter' });
    expect(session.state.editable).toBe(true);
    expect(session.setLocked(false)).toBe(true);
    expect(mux.broadcasts).toContainEqual({ t: 'editor.lock', locked: false });
  });

  it('room.exit and the unbind function destroy the session and release every listener', async () => {
    const unbind = bindEditor(mux as unknown as DataChannelMux, bus);
    const session = await loadEditorSession();
    const doc = session.content;
    expect(mux.listeners()).toBeGreaterThan(0);
    bus.emit('room.exit', { reason: 'user' });
    expect(getEditorSession()).toBeNull();
    expect(mux.listeners()).toBe(0);
    expect(() => doc.getMap('x').set('k', 1)).not.toThrow(); // destroyed doc: no listener left that could throw
    unbind(); // idempotent
    expect(session.setLocked(true)).toBe(false);
    // a second room: new wiring, new session
    const unbind2 = bindEditor(mux as unknown as DataChannelMux, bus);
    expect(await loadEditorSession()).not.toBe(session);
    unbind2();
    expect(getEditorSession()).toBeNull();
  });

  it('without wiring the session is inert: local only, nothing is sent', async () => {
    const s = await loadEditorSession();
    s.content.getText('t').insert(0, 'x');
    expect(s.state.editable).toBe(true);
    expect(s.stats.content).toBeNull();
    expect(new Y.Doc()).toBeDefined();
  });

  it('link policy: absolute public http(s) only', () => {
    for (const ok of ['https://example.org', 'http://example.org/a?b=c#d']) expect(isSafeEditorLink(ok)).toBe(true);
    for (const bad of ['', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'http://localhost', 'http://10.0.0.1/', '/relative', 'https://example.org/' + 'a'.repeat(2100)]) expect(isSafeEditorLink(bad)).toBe(false);
  });
});
