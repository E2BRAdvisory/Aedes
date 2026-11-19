import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';

import { EditorSession } from '../core/collab/yjs/EditorSession';
import { FakeYNet, seeded } from '../core/collab/yjs/testing/FakeYNet';
import { buildExtensions } from '../features/editor/extensions';
import { isSafeEditorLink } from './services';

const live: { editor: Editor; session: EditorSession }[] = [];
afterEach(() => {
  for (const l of live.splice(0)) {
    l.editor.destroy();
    l.session.destroy();
  }
});

function peer(net: FakeYNet, id: string, presenters: ReadonlySet<string>): { editor: Editor; session: EditorSession } {
  const session = new EditorSession({
    transport: net.node(id),
    isPresenter: (p) => presenters.has(p),
    isLocalPresenter: () => presenters.has(id),
    nameOf: (p) => p,
  });
  session.setLocalUser(id, id);
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: buildExtensions({ session, isSafeLink: isSafeEditorLink, localUser: { name: id, color: 'hsl(10 62% 56%)' } }),
  });
  const p = { editor, session };
  live.push(p);
  return p;
}

describe('TipTap editors over the Yjs provider', () => {
  it('three editors typing and formatting together converge on the same document', () => {
    const net = new FakeYNet();
    net.maxMessageSize = 16 * 1024;
    const presenters = new Set(['A']);
    const [a, b, c] = ['A', 'B', 'C'].map((id) => peer(net, id, presenters)) as [ReturnType<typeof peer>, ReturnType<typeof peer>, ReturnType<typeof peer>];
    net.connect('A', 'B');
    net.connect('B', 'C');
    net.connect('A', 'C');
    net.flush();
    const rnd = seeded(7);
    const all = [a, b, c];
    for (let i = 0; i < 30; i++) {
      const p = all[Math.floor(rnd() * 3)] as (typeof all)[number];
      const chain = p.editor.chain().focus('end');
      if (rnd() < 0.25) chain.toggleBold().insertContent(`b${String(i)} `).run();
      else if (rnd() < 0.3) chain.setTextColor('warn').insertContent(`c${String(i)} `).run();
      else chain.insertContent(`${String(i)}-${p.session.awareness.clientID % 10} `).run();
      if (rnd() < 0.4) {
        let budget = 4;
        net.flush((l) => (budget-- > 0 ? Math.floor(rnd() * l.length) : 0));
      }
    }
    net.flush((l) => Math.floor(rnd() * l.length));
    const html = a.editor.getHTML();
    expect(html.length).toBeGreaterThan(50);
    expect(b.editor.getHTML()).toBe(html);
    expect(c.editor.getHTML()).toBe(html);
  });

  it('a late joiner gets the formatted document, including a text above 16 KiB', () => {
    const net = new FakeYNet();
    net.maxMessageSize = 16 * 1024;
    const presenters = new Set(['A']);
    const a = peer(net, 'A', presenters);
    a.editor.chain().focus().insertContent(`<h1>Title</h1><p>${'lorem ipsum '.repeat(4000)}</p><p><strong>end</strong></p>`).run();
    const b = peer(net, 'B', presenters);
    net.connect('A', 'B');
    net.flush();
    expect(b.editor.getHTML()).toBe(a.editor.getHTML());
    expect(b.editor.getHTML()).toContain('<h1>Title</h1>');
    expect(b.session.stats.content?.malformed).toBe(0);
  });

  it('the lock makes remote editors read-only and keeps a modified guest out of the presenter document', () => {
    const net = new FakeYNet();
    const presenters = new Set(['H']);
    const h = peer(net, 'H', presenters);
    const g = peer(net, 'G', presenters);
    net.connect('H', 'G');
    net.flush();
    h.session.setLocked(true);
    net.flush();
    expect(g.session.state.editable).toBe(false);
    g.editor.setEditable(g.session.state.editable);
    expect(g.editor.isEditable).toBe(false);
    // a guest that bypasses the UI still cannot change what the presenter sees
    g.editor.chain().focus().insertContent('tampered').run();
    net.flush();
    expect(h.editor.getHTML()).not.toContain('tampered');
    h.editor.chain().focus().insertContent('official').run();
    net.flush();
    expect(g.editor.getHTML()).toContain('official');
  });

  it('a peer that leaves loses its cursor; destroying a side detaches it from the transport', () => {
    const net = new FakeYNet();
    const presenters = new Set<string>();
    const a = peer(net, 'A', presenters);
    peer(net, 'B', presenters);
    net.connect('A', 'B');
    net.flush();
    expect(a.session.remoteEditors()).toBe(1);
    net.disconnect('A', 'B');
    expect(a.session.remoteEditors()).toBe(0);
    a.editor.destroy();
    a.session.destroy();
    expect(net.node('A').frameHandlers.size).toBe(0);
    live.shift();
  });
});
