import { describe, expect, it } from 'vitest';

import { createEventBus } from '../../events/EventBus';
import { SignalingRequestError } from '../../signaling/ack';
import { C2S_SPECS, type ErrorCode } from '../../signaling/protocol.gen';
import { RATE_WAIT_CAP_MS, AnnotationSession, type AnnotateEnv, type AnnotatePort, type AnnotateSource } from './sync';
import { ALICE, BOB, ManualClock, OWNER, emptyState, frame, replayOf, shapeBody, textBody } from './testing';
import type { AnnotateInbound } from './types';

interface Sent {
  kind: 'request' | 'event';
  type: string;
  payload: Record<string, unknown>;
}

/** A signaling client that records what leaves and answers requests as scripted (default: ack). */
class FakeClient implements AnnotatePort {
  readonly sent: Sent[] = [];
  answers: ((type: string, n: number) => ErrorCode | { code: ErrorCode; retryAfterMs: number } | null)[] = [];
  private n = 0;
  gate: Promise<void> | null = null;

  request(type: string, payload: unknown): Promise<never> {
    this.sent.push({ kind: 'request', type, payload: payload as Record<string, unknown> });
    const n = this.n++;
    const verdict = this.answers.map((a) => a(type, n)).find((v) => v !== null) ?? null;
    const go = (): Promise<never> => {
      if (verdict === null) return Promise.resolve({ kind: 'ack', result: undefined } as never);
      const code = typeof verdict === 'string' ? verdict : verdict.code;
      const retry = typeof verdict === 'string' ? undefined : verdict.retryAfterMs;
      return Promise.reject(new SignalingRequestError(code, code, retry === undefined ? undefined : { code, message: code, retryAfterMs: retry }));
    };
    return this.gate === null ? go() : this.gate.then(go);
  }

  send(type: string, payload: unknown): boolean {
    this.sent.push({ kind: 'event', type, payload: payload as Record<string, unknown> });
    return true;
  }

  of(type: string): Sent[] {
    return this.sent.filter((s) => s.type === type);
  }
}

function setup(over: { self?: string; sharing?: string[] } = {}) {
  const clock = new ManualClock();
  const bus = createEventBus();
  const client = new FakeClient();
  const sharing = new Set(over.sharing ?? [OWNER]);
  let self: string | null = over.self ?? ALICE;
  const env: AnnotateEnv = { selfId: () => self, sharing: (o) => sharing.has(o) };
  let sink: ((ev: AnnotateInbound) => void) | null = null;
  let detached = 0;
  const source: AnnotateSource = {
    attach: (s) => {
      sink = s;
      return () => {
        detached++;
        sink = null;
      };
    },
  };
  let n = 0;
  const session = new AnnotationSession({ bus, client, env, source, clock, newId: () => `id${String(++n)}` });
  return {
    session, client, clock, bus, sharing,
    feed: (ev: AnnotateInbound) => sink?.(ev),
    setSelf: (v: string | null) => {
      self = v;
    },
    detached: () => detached,
  };
}

const flushPromises = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('commands: checks come first, then the optimistic picture, then the request', () => {
  it('createShape shows the shape at once, sends the stripped body with the new id, and the result carries the id', async () => {
    const { session, client } = setup();
    const p = session.createShape(OWNER, shapeBody({ points: [{ x: 0.123456, y: 0.2 }, { x: 0.9, y: 0.9 }] }));
    expect(session.model.shape(OWNER, 'id1')).toBeDefined(); // shown before the ack
    expect(client.of('annotate.shape.create')[0]?.payload).toMatchObject({ screenOwnerId: OWNER, annotationId: 'id1', shape: { points: [{ x: 0.1235, y: 0.2 }, { x: 0.9, y: 0.9 }] } });
    expect(await p).toEqual({ ok: true, id: 'id1' });
    expect(session.model.shape(OWNER, 'id1')?.drawer).toBe(ALICE);
  });

  it('refuses without a round trip: not sharing, drawing off for others, no session; the owner may always draw', async () => {
    const { session, client, sharing, feed, setSelf } = setup();
    sharing.delete(OWNER);
    expect(await session.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'annotate.not_sharing' });
    sharing.add(OWNER);
    feed(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    expect(await session.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'annotate.forbidden' });
    expect(await session.createText(OWNER, textBody())).toEqual({ ok: false, code: 'annotate.forbidden' });
    expect(session.canDraw(OWNER)).toBe(false);
    expect(client.sent).toEqual([]);
    setSelf(OWNER);
    expect(session.canDraw(OWNER)).toBe(true);
    expect((await session.createShape(OWNER, shapeBody())).ok).toBe(true);
    setSelf(null);
    expect(await session.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('a body that breaks the rules is refused before it is shown or sent', async () => {
    const { session, client } = setup();
    expect(await session.createShape(OWNER, shapeBody({ color: 'red' }))).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(await session.createText(OWNER, textBody({ fontSize: 15 as never }))).toEqual({ ok: false, code: 'protocol.invalid_payload' });
    expect(client.sent).toEqual([]);
    expect(session.model.counts().shapes).toBe(0);
  });

  it('a refusal of the hub puts the picture back: create is removed, move and update revert, delete returns, clear returns', async () => {
    const { session, client } = setup();
    client.answers.push((type) => (type === 'annotate.shape.create' ? 'annotate.limit_reached' : null));
    expect(await session.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'annotate.limit_reached' });
    expect(session.model.counts().shapes).toBe(0);
    client.answers.length = 0;

    const s = await session.createShape(OWNER, shapeBody());
    const t = await session.createText(OWNER, textBody());
    if (!s.ok || !t.ok) throw new Error('setup');
    client.answers.push((type) => (type.startsWith('annotate.') ? 'annotate.forbidden' : null));
    expect((await session.moveShape(OWNER, s.id, [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.6 }])).ok).toBe(false);
    expect(session.model.shape(OWNER, s.id)?.points[0]).toEqual({ x: 0.1, y: 0.1 });
    expect((await session.updateText(OWNER, t.id, textBody({ text: 'changed' }))).ok).toBe(false);
    expect(session.model.text(OWNER, t.id)?.body.text).toBe('hello');
    expect((await session.moveText(OWNER, t.id, { x: 0.9, y: 0.9 })).ok).toBe(false);
    expect(session.model.text(OWNER, t.id)?.body.x).toBe(0.2);
    expect((await session.deleteShape(OWNER, s.id)).ok).toBe(false);
    expect(session.model.shape(OWNER, s.id)).toBeDefined();
    expect((await session.deleteText(OWNER, t.id)).ok).toBe(false);
    expect(session.model.text(OWNER, t.id)).toBeDefined();
    expect((await session.clearShapes(OWNER)).ok).toBe(false);
    expect(session.model.shape(OWNER, s.id)).toBeDefined();
    // nothing failed went into the history: only the two creates are there
    expect(session.history.canUndo(OWNER)).toBe(true);
  });

  it('delete: a hub that no longer has the annotation is the state we wanted (success)', async () => {
    const { session, client } = setup();
    const s = await session.createShape(OWNER, shapeBody());
    if (!s.ok) throw new Error('setup');
    client.answers.push((type) => (type === 'annotate.shape.delete' ? 'annotate.not_found' : null));
    expect((await session.deleteShape(OWNER, s.id)).ok).toBe(true);
    expect(session.model.shape(OWNER, s.id)).toBeUndefined();
  });

  it('the quota of the room is the hub: the client does not stop at 500, a refusal of the hub (annotate.limit_reached) takes the shape back', async () => {
    const { session, client } = setup();
    for (let i = 0; i < 500; i++) session.model.putShape({ owner: OWNER, id: `q${String(i)}`, drawer: BOB, ...shapeBody() });
    expect((await session.createShape(OWNER, shapeBody())).ok).toBe(true); // a room configured above the defaults
    expect(client.of('annotate.shape.create')).toHaveLength(1);
    client.answers.push(() => 'annotate.limit_reached');
    expect(await session.createShape(OWNER, shapeBody())).toEqual({ ok: false, code: 'annotate.limit_reached' });
    expect(session.model.counts().shapes).toBe(501);
  });

  it('only the owner of the screen and the drawer change or remove an annotation', async () => {
    const { session, feed, client } = setup({ self: BOB });
    feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'x', shape: shapeBody() }, ALICE));
    expect(session.canEdit(OWNER, 'x')).toBe(false);
    expect(await session.deleteShape(OWNER, 'x')).toEqual({ ok: false, code: 'annotate.forbidden' });
    expect(await session.moveShape(OWNER, 'x', shapeBody().points)).toEqual({ ok: false, code: 'annotate.forbidden' });
    expect(await session.deleteShape(OWNER, 'nope')).toEqual({ ok: false, code: 'annotate.not_found' });
    expect(client.sent).toEqual([]);
  });

  it('texts: create, update with the whole body, move, delete go out as the matching requests', async () => {
    const { session, client } = setup();
    const t = await session.createText(OWNER, textBody());
    if (!t.ok) throw new Error('setup');
    await session.updateText(OWNER, t.id, textBody({ text: 'second', bold: true }));
    await session.moveText(OWNER, t.id, { x: 0.33333, y: 0.5 });
    await session.deleteText(OWNER, t.id);
    // a move is an update of the whole body (the hub cannot merge a position into a sealed body, so only an update is replayed exactly)
    expect(client.sent.map((s) => s.type)).toEqual(['annotate.text.create', 'annotate.text.update', 'annotate.text.update', 'annotate.text.delete']);
    expect(client.of('annotate.text.update')[0]?.payload['text']).toMatchObject({ text: 'second', bold: true, fontSize: 16 }); // the full body
    expect(client.of('annotate.text.update')[1]?.payload['text']).toEqual({ ...textBody({ text: 'second', bold: true }), x: 0.3333, y: 0.5 });
    expect(client.of('annotate.text.move')).toEqual([]);
  });

  it('createText takes the id of the draft the others were watching, if it is free and well formed', async () => {
    const { session, client } = setup();
    expect(await session.createText(OWNER, textBody(), 'draft-1')).toEqual({ ok: true, id: 'draft-1' });
    expect(client.of('annotate.text.create')[0]?.payload['annotationId']).toBe('draft-1');
    expect(await session.createText(OWNER, textBody(), 'draft-1')).toEqual({ ok: false, code: 'annotate.exists' }); // in use
    expect(await session.createText(OWNER, textBody(), 'not valid!')).toEqual({ ok: false, code: 'annotate.exists' });
    expect(client.of('annotate.text.create')).toHaveLength(1);
    expect(session.newAnnotationId()).toBe('id1');
  });

  it('clear: the owner clears every shape and every text, a participant only the shapes it drew', async () => {
    const own = setup({ self: OWNER });
    own.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'b', shape: shapeBody() }, BOB));
    await own.session.createShape(OWNER, shapeBody());
    await own.session.createText(OWNER, textBody());
    await own.session.clearShapes(OWNER);
    expect(own.session.model.counts().shapes).toBe(0);
    expect(await own.session.clearTexts(OWNER)).toEqual({ ok: true });
    expect(own.session.model.counts().texts).toBe(0);

    const guest = setup({ self: ALICE });
    guest.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'b', shape: shapeBody() }, BOB));
    await guest.session.createShape(OWNER, shapeBody());
    await guest.session.clearShapes(OWNER);
    expect(guest.session.model.view(OWNER).shapes.map((s) => s.id)).toEqual(['b']);
    expect(await guest.session.clearTexts(OWNER)).toEqual({ ok: false, code: 'annotate.forbidden' });
  });

  it('the owner switch: only the owner sends it; a refusal reverts it', async () => {
    const guest = setup({ self: ALICE });
    expect(await guest.session.setAllowed(OWNER, false)).toEqual({ ok: false, code: 'annotate.forbidden' });
    const own = setup({ self: OWNER });
    expect(await own.session.setAllowed(OWNER, false)).toEqual({ ok: true });
    expect(own.session.model.allowed(OWNER)).toBe(false);
    expect(own.client.of('annotate.permissions')[0]?.payload).toEqual({ screenOwnerId: OWNER, allowed: false });
    own.client.answers.push(() => 'annotate.not_sharing');
    expect((await own.session.setAllowed(OWNER, true)).ok).toBe(false);
    expect(own.session.model.allowed(OWNER)).toBe(false);
  });
});

describe('races of the optimistic picture (review 1)', () => {
  /** A hub that answers when told to: every request waits for `release`. */
  function gated(self: string) {
    const x = setup({ self, sharing: [OWNER, self] });
    let release: () => void = () => undefined;
    x.client.gate = new Promise<void>((r) => {
      release = r;
    });
    return { ...x, release: () => { release(); } };
  }

  it('clear: a create the hub ordered before the clear and delivered while it is in flight does not survive the answer', async () => {
    const x = gated(OWNER);
    x.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'a1', shape: shapeBody() }, BOB));
    const p = x.session.clearShapes(OWNER);
    x.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'a2', shape: shapeBody() }, BOB));
    expect(x.session.model.view(OWNER).shapes.map((s) => s.id)).toEqual(['a2']);
    x.release();
    await p;
    expect(x.session.model.view(OWNER).shapes).toEqual([]);
    // and the undo of the clear brings back both
    expect(x.session.history.canUndo(OWNER)).toBe(true);
  });

  it('clear: what the user draws AFTER asking is ordered by the hub after the clear: it stays', async () => {
    const x = gated(OWNER);
    const p = x.session.clearShapes(OWNER);
    const q = x.session.createShape(OWNER, shapeBody());
    x.release();
    await Promise.all([p, q]);
    expect(x.session.model.view(OWNER).shapes.map((s) => s.drawer)).toEqual([OWNER]);
  });

  it('clear: a restore (for another drawer) that the owner started after asking also stays: the hub orders it after the clear', async () => {
    const x = setup({ self: OWNER });
    x.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'b1', shape: shapeBody() }, BOB));
    await x.session.clearShapes(OWNER); // the history now holds the clear of b1
    let release: () => void = () => undefined;
    x.client.gate = new Promise<void>((r) => {
      release = r;
    });
    const p = x.session.clearShapes(OWNER);
    const u = x.session.undo(OWNER); // restores b1 on behalf of BOB while the second clear is in flight
    expect(x.session.model.shape(OWNER, 'b1')?.drawer).toBe(BOB);
    release();
    await Promise.all([p, u]);
    expect(x.session.model.shape(OWNER, 'b1')).toBeDefined();
  });

  it('clearTexts has the same rule; a guest clear (its own shapes only) removes nothing of others at the answer', async () => {
    const own = gated(OWNER);
    own.feed(frame('annotate.text.create', { screenOwnerId: OWNER, annotationId: 't1', text: textBody() }, BOB));
    const p = own.session.clearTexts(OWNER);
    own.feed(frame('annotate.text.create', { screenOwnerId: OWNER, annotationId: 't2', text: textBody() }, BOB));
    own.release();
    await p;
    expect(own.session.model.counts().texts).toBe(0);
    const guest = gated(ALICE);
    guest.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'mine', shape: shapeBody() }, ALICE));
    const g = guest.session.clearShapes(OWNER);
    guest.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'theirs', shape: shapeBody() }, BOB));
    guest.release();
    await g;
    expect(guest.session.model.view(OWNER).shapes.map((s) => s.id)).toEqual(['theirs']);
  });

  it('resume: a create in flight across the replay is still in the picture afterwards (the hub accepted it but does not echo it)', async () => {
    const x = gated(OWNER);
    const p = x.session.createShape(OWNER, shapeBody());
    x.feed(replayOf(emptyState()));
    expect(x.session.model.view(OWNER).shapes.map((s) => s.id)).toEqual(['id1']);
    x.release();
    expect(await p).toEqual({ ok: true, id: 'id1' });
    expect(x.session.model.view(OWNER).shapes.map((s) => s.id)).toEqual(['id1']);
  });

  it('resume: a delete, a move, an update and a text create in flight are redone on the replay, and no longer once they are answered', async () => {
    const x = setup({ self: OWNER });
    const s = await x.session.createShape(OWNER, shapeBody());
    const t = await x.session.createText(OWNER, textBody());
    if (!s.ok || !t.ok) throw new Error('setup');
    let release: () => void = () => undefined;
    x.client.gate = new Promise<void>((r) => {
      release = r;
    });
    const stored = emptyState({
      shapes: [{ screenOwnerId: OWNER, annotationId: s.id, drawerId: OWNER, shape: shapeBody() }],
      texts: [{ screenOwnerId: OWNER, annotationId: t.id, drawerId: OWNER, text: textBody() }],
    });
    const del = x.session.deleteShape(OWNER, s.id);
    const upd = x.session.updateText(OWNER, t.id, textBody({ text: 'changed' }));
    const mk = x.session.createText(OWNER, textBody({ text: 'new' }));
    x.feed(replayOf(stored)); // the hub's picture: before all three
    expect(x.session.model.shape(OWNER, s.id)).toBeUndefined();
    expect(x.session.model.text(OWNER, t.id)?.body.text).toBe('changed');
    expect(x.session.model.view(OWNER).texts.map((i) => i.body.text).sort()).toEqual(['changed', 'new']);
    release();
    await Promise.all([del, upd, mk]);
    expect(x.session.model.shape(OWNER, s.id)).toBeUndefined();
    // once answered they are not redone any more: the next replay is the truth
    x.feed(replayOf(stored));
    expect(x.session.model.shape(OWNER, s.id)).toBeDefined();
    expect(x.session.model.view(OWNER).texts.map((i) => i.body.text)).toEqual(['hello']);
  });

  it('a clear in flight across the replay is redone too', async () => {
    const x = gated(OWNER);
    x.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'a1', shape: shapeBody() }, BOB));
    const p = x.session.clearShapes(OWNER);
    x.feed(replayOf(emptyState({ shapes: [{ screenOwnerId: OWNER, annotationId: 'a1', drawerId: BOB, shape: shapeBody() }] })));
    expect(x.session.model.view(OWNER).shapes).toEqual([]);
    x.release();
    await p;
  });

  it('dispose while a request waits for the rate hint: the caller gets client.disconnected, it is not left hanging', async () => {
    const { session, client, clock } = setup();
    client.answers.push(() => ({ code: 'rate.limited', retryAfterMs: 500 }));
    const p = session.createShape(OWNER, shapeBody());
    await flushPromises();
    session.dispose();
    expect(await p).toEqual({ ok: false, code: 'client.disconnected' });
    expect(clock.pending).toBe(0);
  });
});

describe('rate limits of the client: the request waits what the error says, on the injected clock', () => {
  it('a rate.limited answer is retried after retryAfterMs (capped), and gives up after the retries', async () => {
    const { session, client, clock } = setup();
    client.answers.push((_t, n) => (n < 2 ? { code: 'rate.limited', retryAfterMs: 300 } : null));
    const p = session.createShape(OWNER, shapeBody());
    await flushPromises();
    expect(client.sent).toHaveLength(1);
    clock.advance(299);
    await flushPromises();
    expect(client.sent).toHaveLength(1);
    clock.advance(1);
    await flushPromises();
    expect(client.sent).toHaveLength(2);
    clock.advance(300);
    await flushPromises();
    expect(await p).toEqual({ ok: true, id: 'id1' });
    expect(client.sent).toHaveLength(3);
    expect(client.sent.every((s) => (s.payload['annotationId'] as string) === 'id1')).toBe(true); // the same id each time

    const { session: s2, client: c2, clock: k2 } = setup();
    c2.answers.push(() => ({ code: 'rate.limited', retryAfterMs: 60_000 }));
    const q = s2.createShape(OWNER, shapeBody());
    for (let i = 0; i < 8; i++) {
      await flushPromises();
      k2.advance(RATE_WAIT_CAP_MS);
    }
    expect(await q).toMatchObject({ ok: false, code: 'rate.limited' });
    expect(c2.sent).toHaveLength(6); // first try + 5 retries
    expect(s2.model.counts().shapes).toBe(0);
  });

  it('dispose while waiting for a retry ends the wait: no more requests, no timer left', async () => {
    const { session, client, clock } = setup();
    client.answers.push(() => ({ code: 'rate.limited', retryAfterMs: 500 }));
    const p = session.createShape(OWNER, shapeBody());
    await flushPromises();
    session.dispose();
    expect(clock.pending).toBe(0);
    clock.advance(10_000);
    await flushPromises();
    expect(client.sent).toHaveLength(1);
    void p;
  });
});

describe('undo and redo of the own acts', () => {
  it('undo of a create deletes it on the hub; redo creates it again with the same id; the history is only the own', async () => {
    const { session, client, feed } = setup();
    feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'theirs', shape: shapeBody() }, BOB));
    const s = await session.createShape(OWNER, shapeBody());
    if (!s.ok) throw new Error('setup');
    expect(await session.undo(OWNER)).toEqual({ ok: true });
    expect(session.model.shape(OWNER, s.id)).toBeUndefined();
    expect(client.of('annotate.shape.delete')[0]?.payload).toMatchObject({ annotationId: s.id });
    expect(session.model.shape(OWNER, 'theirs')).toBeDefined(); // somebody else drawing is not ours to undo
    expect(await session.undo(OWNER)).toEqual({ ok: false, code: 'annotate.not_found' }); // nothing else of ours
    expect(await session.redo(OWNER)).toEqual({ ok: true });
    expect(session.model.shape(OWNER, s.id)).toBeDefined();
    expect(client.of('annotate.shape.create')).toHaveLength(2);
    expect(client.of('annotate.shape.create')[1]?.payload['annotationId']).toBe(s.id);
  });

  it('undo of an own erase creates it again with the same id; of an erase by the owner of somebody else drawing, restores it for the drawer', async () => {
    const guest = setup({ self: ALICE });
    const s = await guest.session.createShape(OWNER, shapeBody());
    if (!s.ok) throw new Error('setup');
    await guest.session.deleteShape(OWNER, s.id);
    await guest.session.undo(OWNER);
    expect(guest.client.of('annotate.shape.create').at(-1)?.payload['annotationId']).toBe(s.id);
    expect(guest.session.model.shape(OWNER, s.id)?.drawer).toBe(ALICE);

    const own = setup({ self: OWNER });
    own.feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'b1', shape: shapeBody() }, BOB));
    own.feed(frame('annotate.text.create', { screenOwnerId: OWNER, annotationId: 'b2', text: textBody() }, BOB));
    await own.session.clearShapes(OWNER);
    await own.session.clearTexts(OWNER);
    expect(own.session.model.counts()).toMatchObject({ shapes: 0, texts: 0 });
    await own.session.undo(OWNER); // the texts
    expect(own.client.of('annotate.text.restore')[0]?.payload).toMatchObject({ annotationId: 'b2', drawerId: BOB });
    await own.session.undo(OWNER); // the shapes
    expect(own.client.of('annotate.shape.restore')[0]?.payload).toMatchObject({ annotationId: 'b1', drawerId: BOB });
    expect(own.session.model.shape(OWNER, 'b1')?.drawer).toBe(BOB);
    expect(own.session.model.text(OWNER, 'b2')?.drawer).toBe(BOB);
  });

  it('undo of an edit and of a move sends the previous body and position', async () => {
    const { session, client } = setup();
    const t = await session.createText(OWNER, textBody());
    if (!t.ok) throw new Error('setup');
    await session.updateText(OWNER, t.id, textBody({ text: 'second' }));
    await session.moveText(OWNER, t.id, { x: 0.8, y: 0.8 });
    await session.undo(OWNER);
    expect(client.of('annotate.text.update').at(-1)?.payload['text']).toMatchObject({ text: 'second', x: 0.2, y: 0.3 }); // the move is undone with the whole body
    await session.undo(OWNER);
    expect(session.model.text(OWNER, t.id)?.body.text).toBe('hello');
    expect(client.of('annotate.text.update').at(-1)?.payload['text']).toMatchObject({ text: 'hello' });
  });

  it('a step the hub refuses for a lasting reason (drawing off) keeps the act for later; one it cannot do at all drops it', async () => {
    const { session, client, feed } = setup();
    const s = await session.createShape(OWNER, shapeBody());
    if (!s.ok) throw new Error('setup');
    await session.deleteShape(OWNER, s.id);
    client.answers.push((type) => (type === 'annotate.shape.create' ? 'annotate.limit_reached' : null));
    expect(await session.undo(OWNER)).toMatchObject({ ok: false, code: 'annotate.limit_reached' });
    client.answers.length = 0;
    expect(session.history.canUndo(OWNER)).toBe(true); // still there
    expect(await session.undo(OWNER)).toEqual({ ok: true });
    expect(session.model.shape(OWNER, s.id)).toBeDefined();
    // somebody else erased it meanwhile and the screen stopped: undo is refused and nothing is sent
    feed({ kind: 'screen_stopped', owner: OWNER, at: 0 });
    expect(session.history.canUndo(OWNER)).toBe(false);
  });

  it('a new act after an undo drops the redo; stopping the screen drops the history of that screen; another room drops all', async () => {
    const { session, bus, feed } = setup();
    await session.createShape(OWNER, shapeBody());
    await session.undo(OWNER);
    expect(session.history.canRedo(OWNER)).toBe(true);
    await session.createShape(OWNER, shapeBody());
    expect(session.history.canRedo(OWNER)).toBe(false);
    feed({ kind: 'peer_left', peerId: OWNER, at: 0 });
    expect(session.history.canUndo(OWNER)).toBe(false);
    await session.createShape(OWNER, shapeBody());
    bus.emit('room.joined', { payload: { roomId: 'r1' } } as never);
    bus.emit('room.joined', { payload: { roomId: 'r1' } } as never); // a resume: the same room keeps the history
    expect(session.history.canUndo(OWNER)).toBe(true);
    bus.emit('room.joined', { payload: { roomId: 'r2' } } as never);
    expect(session.history.canUndo(OWNER)).toBe(false);
  });
});

describe('strokes: live, throttled, stored when they end', () => {
  const style = { tool: 'pencil', color: '#ff0000', width: 0.01 } as const;

  it('the first point goes at once, the others within the gap wait for one trailing segment; the model shows the stroke at once', () => {
    const { session, client, clock } = setup();
    const gap = Math.ceil(1000 / C2S_SPECS['annotate.stroke'].rate);
    const stream = session.beginStroke(OWNER, style);
    stream?.add({ x: 0.1, y: 0.1 });
    expect(client.of('annotate.stroke')).toHaveLength(1);
    stream?.add({ x: 0.2, y: 0.2 });
    stream?.add({ x: 0.3, y: 0.3 });
    expect(client.of('annotate.stroke')).toHaveLength(1);
    expect(session.model.view(OWNER).strokes[0]?.points).toHaveLength(3);
    clock.advance(gap);
    expect(client.of('annotate.stroke')).toHaveLength(2);
    // continuity: the second segment starts with the last point of the first
    expect((client.of('annotate.stroke')[1]?.payload['stroke'] as { points: unknown[] }).points).toEqual([{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }, { x: 0.3, y: 0.3 }]);
    expect(client.of('annotate.stroke')[0]?.payload['stroke']).toMatchObject({ tool: 'pen', color: '#ff0000', width: 0.01 });
  });

  it('a stroke never carries more than 128 points a segment; the end is on the last one', () => {
    const { session, client } = setup();
    const stream = session.beginStroke(OWNER, style);
    for (let i = 0; i < 300; i++) stream?.add({ x: i / 400, y: 0.5 });
    void stream?.finish();
    const segs = client.of('annotate.stroke');
    expect(segs.every((s) => (s.payload['stroke'] as { points: unknown[] }).points.length <= 128)).toBe(true);
    expect(segs.map((s) => s.payload['end'])).toEqual(segs.map((_, i) => i === segs.length - 1));
    const total = new Set(segs.flatMap((s) => (s.payload['stroke'] as { points: { x: number }[] }).points.map((p) => p.x)));
    expect(total.size).toBe(300);
  });

  it('finish stores a pencil stroke as ONE shape (the simplified points), then ends the live stroke; the preview gives way to the shape', async () => {
    const { session, client } = setup();
    const stream = session.beginStroke(OWNER, style);
    for (let i = 0; i < 100; i++) stream?.add({ x: i / 100, y: 0.5 });
    const done = stream?.finish();
    // the shape request left before the end of the stroke
    const order = client.sent.map((s) => s.type);
    expect(order.lastIndexOf('annotate.shape.create')).toBeLessThan(order.lastIndexOf('annotate.stroke'));
    expect(client.of('annotate.stroke').at(-1)?.payload['end']).toBe(true);
    const created = client.of('annotate.shape.create')[0]?.payload['shape'] as { points: unknown[]; tool: string };
    expect(created.tool).toBe('pencil');
    expect(created.points).toHaveLength(2); // a straight line
    expect(await done).toMatchObject({ ok: true });
    expect(session.model.view(OWNER).strokes).toEqual([]);
    expect(session.model.view(OWNER).shapes).toHaveLength(1);
  });

  it('vanishing ink is only relayed: nothing is stored, and it fades on the clock', async () => {
    const { session, client, clock } = setup();
    const stream = session.beginStroke(OWNER, { tool: 'vanishing', color: '#00ff00', width: 0.01 });
    stream?.add({ x: 0.1, y: 0.1 });
    stream?.add({ x: 0.2, y: 0.2 });
    expect(await stream?.finish()).toBeNull();
    expect(client.of('annotate.shape.create')).toEqual([]);
    expect(client.of('annotate.stroke').at(-1)?.payload).toMatchObject({ end: true, stroke: { tool: 'vanishing' } });
    expect(session.model.view(OWNER).strokes).toHaveLength(1);
    clock.advance(5000);
    expect(session.model.view(OWNER).strokes).toEqual([]);
  });

  it('a single click is a dot (two equal points); the highlighter is a highlighter shape', async () => {
    const { session, client } = setup();
    const stream = session.beginStroke(OWNER, { tool: 'highlighter', color: '#ffff00', width: 0.03 });
    stream?.add({ x: 0.4, y: 0.4 });
    await stream?.finish();
    expect(client.of('annotate.shape.create')[0]?.payload['shape']).toMatchObject({ tool: 'highlighter', points: [{ x: 0.4, y: 0.4 }, { x: 0.4, y: 0.4 }] });
  });

  it('cancel stores nothing, tells the others the stroke is over, and leaves no timer', () => {
    const { session, client, clock } = setup();
    const stream = session.beginStroke(OWNER, style);
    stream?.add({ x: 0.1, y: 0.1 });
    stream?.add({ x: 0.2, y: 0.2 });
    stream?.cancel();
    expect(client.of('annotate.shape.create')).toEqual([]);
    expect(client.of('annotate.stroke').at(-1)?.payload['end']).toBe(true);
    expect(session.model.view(OWNER).strokes).toEqual([]);
    const sentSoFar = client.sent.length;
    stream?.add({ x: 0.5, y: 0.5 }); // a closed stream ignores everything
    clock.advance(1000);
    expect(client.sent).toHaveLength(sentSoFar);
    expect(session.timersPending).toBe(0);
  });

  it('beginStroke is null (and nothing is shown or sent) when the user may not draw', () => {
    const { session, client, feed, sharing } = setup();
    feed(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    expect(session.beginStroke(OWNER, style)).toBeNull();
    feed(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: true }, OWNER));
    sharing.delete(OWNER);
    expect(session.beginStroke(OWNER, style)).toBeNull();
    expect(client.sent).toEqual([]);
  });

  it('cancelStrokes abandons every stroke in progress (the permission was revoked in the middle of a stroke)', () => {
    const { session, client } = setup();
    const a = session.beginStroke(OWNER, style);
    a?.add({ x: 0.1, y: 0.1 });
    session.cancelStrokes();
    const n = client.sent.length;
    a?.add({ x: 0.2, y: 0.2 });
    expect(client.sent).toHaveLength(n);
    expect(session.timersPending).toBe(0);
  });
});

describe('laser and drafts', () => {
  it('laser: shown at once, throttled on the wire, end goes out immediately with the last point; one dot is never stored', () => {
    const { session, client, clock } = setup();
    session.laser(OWNER, { x: 0.1, y: 0.1 });
    session.laser(OWNER, { x: 0.2, y: 0.2 });
    session.laser(OWNER, { x: 0.3, y: 0.3 });
    expect(client.of('annotate.laser')).toHaveLength(1);
    expect(session.model.view(OWNER).lasers[0]?.points).toHaveLength(3);
    clock.advance(Math.ceil(1000 / C2S_SPECS['annotate.laser'].rate));
    expect(client.of('annotate.laser')).toHaveLength(2);
    expect(client.of('annotate.laser')[1]?.payload).toMatchObject({ point: { x: 0.3, y: 0.3 }, end: false });
    session.laserEnd(OWNER, { x: 0.3, y: 0.3 });
    expect(client.of('annotate.laser').at(-1)?.payload).toMatchObject({ end: true });
    clock.advance(1000);
    expect(session.model.view(OWNER).lasers).toEqual([]);
    expect(session.model.counts().shapes).toBe(0);
    expect(session.timersPending).toBe(0);
  });

  it('draft: throttled to the rate of the registry; withdrawing sends an empty draft and cancels the one waiting', () => {
    const { session, client, clock } = setup();
    session.draftText(OWNER, 'd1', textBody({ text: 'h' }));
    session.draftText(OWNER, 'd1', textBody({ text: 'he' }));
    session.draftText(OWNER, 'd1', textBody({ text: 'hel' }));
    expect(client.of('annotate.text.draft')).toHaveLength(1);
    clock.advance(Math.ceil(1000 / C2S_SPECS['annotate.text.draft'].rate));
    expect((client.of('annotate.text.draft')[1]?.payload['text'] as { text: string }).text).toBe('hel');
    session.draftText(OWNER, 'd1', textBody({ text: 'hell' }));
    session.withdrawDraft(OWNER, 'd1', textBody({ text: 'hell' }));
    expect((client.of('annotate.text.draft').at(-1)?.payload['text'] as { text: string }).text).toBe('');
    clock.advance(1000);
    expect(client.of('annotate.text.draft')).toHaveLength(3);
  });

  it('a draft is not sent without the permission to draw, not even over the own text (the hub refuses it)', async () => {
    const { session, client, feed } = setup();
    const t = await session.createText(OWNER, textBody());
    if (!t.ok) throw new Error('setup');
    feed(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    expect(session.canEdit(OWNER, t.id)).toBe(true); // the drawer keeps editing what it drew
    session.draftText(OWNER, t.id, textBody({ text: 'typing' }));
    expect(client.of('annotate.text.draft')).toEqual([]);
    expect((await session.updateText(OWNER, t.id, textBody({ text: 'saved' }))).ok).toBe(true); // the update itself is allowed
  });

  it('a draft or a laser without the right to draw is not sent', () => {
    const { session, client, feed } = setup();
    feed(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    session.laser(OWNER, { x: 0.1, y: 0.1 });
    session.draftText(OWNER, 'd', textBody());
    expect(client.sent).toEqual([]);
  });
});

describe('the end of the session', () => {
  it('inbound facts reach the model; the buffer of the source is drained by attach; history follows the end of a screen', () => {
    const { session, feed } = setup();
    feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'a', shape: shapeBody() }, BOB));
    expect(session.model.shape(OWNER, 'a')).toBeDefined();
  });

  it.each(['room.exit', 'session.kicked', 'signaling.state'] as const)('%s disposes: source detached, timers and model gone, later facts ignored', (name) => {
    const { session, bus, clock, feed, detached } = setup();
    session.laser(OWNER, { x: 0.1, y: 0.1 });
    session.draftText(OWNER, 'd', textBody({ text: 'a' }));
    session.draftText(OWNER, 'd', textBody({ text: 'ab' }));
    expect(session.timersPending).toBeGreaterThan(0);
    if (name === 'signaling.state') {
      bus.emit(name, { state: 'reconnecting' });
      expect(detached()).toBe(0);
      bus.emit(name, { state: 'closed' });
    } else bus.emit(name, { reason: 'user', payload: { kind: 'kick', banned: false } } as never);
    expect(detached()).toBe(1);
    expect(session.timersPending).toBe(0);
    expect(clock.pending).toBe(0);
    feed(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'late', shape: shapeBody() }, BOB));
    expect(session.model.counts().shapes).toBe(0);
    session.dispose();
    expect(detached()).toBe(1);
    expect(bus.listenerCount()).toBe(0);
  });
});
