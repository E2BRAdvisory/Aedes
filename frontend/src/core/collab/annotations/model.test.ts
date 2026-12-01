import { describe, expect, it } from 'vitest';

import { AnnotateShapesMax, AnnotateTextsMax } from '../../signaling/protocol.gen';
import { SHAPES_MAX, TEXTS_MAX, DRAFT_STALE_MS, DRAFTS_MAX, LASER_DOTS_MAX, LASER_MS, LIVE_POINTS_MAX, LIVE_STROKES_MAX, STROKE_STALE_MS, VANISH_MS, AnnotationModel } from './model';
import { ALICE, BOB, CAROL, ManualClock, OWNER, emptyState, frame, replayOf, shapeBody, textBody } from './testing';

const setup = () => {
  const clock = new ManualClock();
  const model = new AnnotationModel({ clock });
  return { clock, model };
};

const createShape = (id: string, body = shapeBody(), sender: string | null = ALICE, owner = OWNER) =>
  frame('annotate.shape.create', { screenOwnerId: owner, annotationId: id, shape: body, drawerId: BOB }, sender);
const createText = (id: string, body = textBody(), sender = ALICE, owner = OWNER) =>
  frame('annotate.text.create', { screenOwnerId: owner, annotationId: id, text: body }, sender);

describe('stored shapes and texts: identity and authorisation come from the envelope', () => {
  it('the drawer is the envelope sender, never the drawerId member of the payload', () => {
    const { model } = setup();
    model.apply(createShape('s1')); // payload says BOB, the server says ALICE
    expect(model.shape(OWNER, 's1')?.drawer).toBe(ALICE);
    model.apply(createText('t1', textBody(), BOB));
    expect(model.text(OWNER, 't1')?.drawer).toBe(BOB);
  });

  it('a frame without a sender is not attributed and changes nothing (only the hub cleanup of a text delete has none)', () => {
    const { model } = setup();
    model.apply(createShape('s1', shapeBody(), null));
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, null));
    model.apply(frame('annotate.shape.clear', { screenOwnerId: OWNER, clearAll: true }, null));
    expect(model.counts().shapes).toBe(0);
    expect(model.allowed(OWNER)).toBe(true);
    expect(model.counts().ignored.unattributed).toBe(3);
  });

  it('restore is the owner re-creating for the drawer it names; anybody else is refused', () => {
    const { model } = setup();
    model.apply(frame('annotate.shape.restore', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody(), drawerId: BOB }, ALICE));
    expect(model.counts().shapes).toBe(0);
    expect(model.counts().ignored.forbidden).toBe(1);
    model.apply(frame('annotate.shape.restore', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody(), drawerId: BOB }, OWNER));
    expect(model.shape(OWNER, 's1')?.drawer).toBe(BOB);
    model.apply(frame('annotate.text.restore', { screenOwnerId: OWNER, annotationId: 't1', text: textBody(), drawerId: CAROL }, OWNER));
    expect(model.text(OWNER, 't1')?.drawer).toBe(CAROL);
    model.apply(frame('annotate.text.restore', { screenOwnerId: OWNER, annotationId: 't2', text: textBody(), drawerId: CAROL }, BOB));
    expect(model.text(OWNER, 't2')).toBeUndefined();
  });

  it('move, update and delete: the owner of the screen and the drawer may, a third peer may not', () => {
    const { model } = setup();
    model.apply(createShape('s1'));
    model.apply(createText('t1'));
    const pts = [
      { x: 0.5, y: 0.5 },
      { x: 0.6, y: 0.6 },
    ];
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 's1', points: pts }, BOB));
    expect(model.shape(OWNER, 's1')?.points[0]).toEqual({ x: 0.1, y: 0.1 });
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 's1', points: pts }, ALICE));
    expect(model.shape(OWNER, 's1')?.points).toEqual(pts);
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 's1', points: [pts[1], pts[0]] as never }, OWNER));
    expect(model.shape(OWNER, 's1')?.points[0]).toEqual(pts[1]);

    model.apply(frame('annotate.text.update', { screenOwnerId: OWNER, annotationId: 't1', text: textBody({ text: 'forged' }) }, BOB));
    expect(model.text(OWNER, 't1')?.body.text).toBe('hello');
    model.apply(frame('annotate.text.update', { screenOwnerId: OWNER, annotationId: 't1', text: textBody({ text: 'edited' }), drawerId: ALICE }, OWNER));
    expect(model.text(OWNER, 't1')?.body.text).toBe('edited');
    expect(model.text(OWNER, 't1')?.drawer).toBe(ALICE); // the owner editing does not take the text over
    model.apply(frame('annotate.text.move', { screenOwnerId: OWNER, annotationId: 't1', pos: { x: 0.7, y: 0.8 } }, BOB));
    expect(model.text(OWNER, 't1')?.body.x).toBe(0.2);
    model.apply(frame('annotate.text.move', { screenOwnerId: OWNER, annotationId: 't1', pos: { x: 0.7, y: 0.8 } }, ALICE));
    expect(model.text(OWNER, 't1')?.body).toMatchObject({ x: 0.7, y: 0.8, text: 'edited' });

    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 's1' }, BOB));
    model.apply(frame('annotate.text.delete', { screenOwnerId: OWNER, annotationId: 't1' }, BOB));
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 1 });
    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 's1' }, ALICE));
    model.apply(frame('annotate.text.delete', { screenOwnerId: OWNER, annotationId: 't1' }, OWNER));
    expect(model.counts()).toMatchObject({ shapes: 0, texts: 0 });
  });

  it('operations on ids that are not there are ignored (a late update, a replay applied twice)', () => {
    const { model } = setup();
    const before = model.view(OWNER);
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 'nope', points: shapeBody().points }));
    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 'nope' }));
    model.apply(frame('annotate.text.update', { screenOwnerId: OWNER, annotationId: 'nope', text: textBody() }));
    model.apply(frame('annotate.text.move', { screenOwnerId: OWNER, annotationId: 'nope', pos: { x: 0, y: 0 } }));
    model.apply(frame('annotate.text.delete', { screenOwnerId: OWNER, annotationId: 'nope' }));
    expect(model.counts().ignored.unknown).toBe(5);
    expect(model.view(OWNER)).toBe(before);
    // a text id used as a shape id (and the other way round) is an unknown annotation of that kind
    model.apply(createText('t1'));
    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 't1' }, OWNER));
    expect(model.text(OWNER, 't1')).toBeDefined();
  });

  it('an id is used once per screen, by a shape or a text: the repeat is ignored and the first one stays', () => {
    const { model } = setup();
    model.apply(createShape('x', shapeBody({ color: '#111111' })));
    model.apply(createShape('x', shapeBody({ color: '#222222' })));
    model.apply(createText('x'));
    expect(model.shape(OWNER, 'x')?.color).toBe('#111111');
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 0 });
    expect(model.counts().ignored.exists).toBe(2);
    // another screen is another id space
    model.apply(createShape('x', shapeBody(), ALICE, BOB));
    expect(model.shape(BOB, 'x')).toBeDefined();
  });

  it('the model keeps what the hub delivers: more than the default quotas (500 shapes, 200 texts) are shown, the hub is the authority', () => {
    const { model } = setup();
    for (let i = 0; i < AnnotateShapesMax + 100; i++) model.apply(createShape(`s${String(i)}`, shapeBody(), ALICE, i % 2 === 0 ? OWNER : BOB));
    for (let i = 0; i < AnnotateTextsMax + 100; i++) model.apply(createText(`t${String(i)}`, textBody(), ALICE, i % 2 === 0 ? OWNER : BOB));
    expect(model.counts()).toMatchObject({ shapes: AnnotateShapesMax + 100, texts: AnnotateTextsMax + 100 });
    expect(model.counts().ignored.limit).toBe(0);
  });

  it('a safety ceiling (declared, far above the defaults) bounds the memory against a hostile server; room again once one goes', () => {
    const model = new AnnotationModel({ clock: new ManualClock(), limits: { shapes: 5, texts: 3 } });
    for (let i = 0; i < 8; i++) model.apply(createShape(`s${String(i)}`, shapeBody(), ALICE, i % 2 === 0 ? OWNER : BOB));
    for (let i = 0; i < 6; i++) model.apply(createText(`t${String(i)}`, textBody(), ALICE, i % 2 === 0 ? OWNER : BOB));
    expect(model.counts()).toMatchObject({ shapes: 5, texts: 3 });
    expect(model.counts().ignored.limit).toBe(3 + 3);
    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 's0' }, OWNER));
    model.apply(createShape('again'));
    expect(model.counts().shapes).toBe(5);
    expect(SHAPES_MAX).toBeGreaterThanOrEqual(10 * AnnotateShapesMax);
    expect(TEXTS_MAX).toBeGreaterThanOrEqual(10 * AnnotateTextsMax);
  });

  it('paint order is the storing order, and an update keeps the place', () => {
    const { model } = setup();
    model.apply(createShape('a'));
    model.apply(createShape('b'));
    model.apply(createShape('c'));
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 'a', points: shapeBody().points }, OWNER));
    expect(model.view(OWNER).shapes.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('what a body must satisfy before it is kept (the rules of the hub, again)', () => {
  it('a body outside the rules is left out and counted; the rest of the picture is untouched', () => {
    const { model } = setup();
    model.apply(createShape('ok'));
    model.apply(createShape('far', shapeBody({ points: [{ x: 2, y: 0 }, { x: 0, y: 0 }] })));
    model.apply(createShape('one', shapeBody({ points: [{ x: 0.1, y: 0.1 }] })));
    model.apply(createShape('width', shapeBody({ width: 0.5 })));
    model.apply(createShape('color', shapeBody({ color: 'red' })));
    model.apply(createText('big', textBody({ fontSize: 17 as never })));
    model.apply(createText('rot', textBody({ rotation: 20 as never })));
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 0 });
    expect(model.counts().ignored.invalid).toBe(6);
  });

  it('members outside the contract are dropped from the stored body and the text is normalised', () => {
    const { model } = setup();
    model.apply(createText('t', { ...textBody({ text: 'a​b\u0007c' }), extra: 'x' } as never));
    expect(model.text(OWNER, 't')?.body.text).toBe('abc');
    expect(Object.keys(model.text(OWNER, 't')?.body ?? {})).not.toContain('extra');
  });

  it('a body that is still sealed (no key in this room) is counted as unreadable and never breaks the model', () => {
    const { model } = setup();
    const sealed = { enc: 'A256GCM', iv: 'A'.repeat(16), ct: 'B'.repeat(40) };
    model.apply(createShape('good'));
    model.apply(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'sealed', shape: sealed as never }, ALICE));
    model.apply(frame('annotate.text.update', { screenOwnerId: OWNER, annotationId: 'good', text: sealed as never }, OWNER));
    model.apply(frame('annotate.stroke', { screenOwnerId: OWNER, stroke: sealed as never, end: false }, ALICE));
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 0, unreadable: 2 });
    expect(model.shape(OWNER, 'good')).toBeDefined();
    // a thing that merely looks sealed is invalid, not unreadable
    model.apply(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 'fake', shape: { enc: 'x' } as never }, ALICE));
    expect(model.counts().unreadable).toBe(2);
    expect(model.shape(OWNER, 'fake')).toBeUndefined();
  });
});

describe('the permission of the owner', () => {
  it('only the owner of the screen changes it; the others may draw until it is off, the owner always may', () => {
    const { model } = setup();
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, ALICE));
    expect(model.allowed(OWNER)).toBe(true);
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    expect(model.allowed(OWNER)).toBe(false);
    expect(model.view(OWNER).allowed).toBe(false);

    model.apply(createShape('by-alice'));
    model.apply(frame('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'vanishing', points: [{ x: 0.1, y: 0.1 }] }, end: false }, ALICE));
    model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.1, y: 0.1 }, end: false }, ALICE));
    model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 'd', text: textBody() }, ALICE));
    model.apply(createText('by-alice-text'));
    expect(model.counts()).toMatchObject({ shapes: 0, texts: 0 });
    expect(model.view(OWNER)).toMatchObject({ strokes: [], lasers: [], drafts: [] });
    expect(model.counts().ignored.forbidden).toBe(5 + 1);

    model.apply(createShape('by-owner', shapeBody(), OWNER));
    expect(model.shape(OWNER, 'by-owner')).toBeDefined();
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: true }, OWNER));
    model.apply(createShape('by-alice'));
    expect(model.shape(OWNER, 'by-alice')).toBeDefined();
  });

  it('a drawer keeps what it drew when the owner turns drawing off, and may still edit it', () => {
    const { model } = setup();
    model.apply(createShape('mine'));
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    model.apply(frame('annotate.shape.move', { screenOwnerId: OWNER, annotationId: 'mine', points: shapeBody().points }, ALICE));
    model.apply(frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 'mine' }, ALICE));
    expect(model.shape(OWNER, 'mine')).toBeUndefined();
    expect(model.counts().ignored.forbidden).toBe(0);
  });

  it('revoked in the middle of a stroke: the strokes, laser and drafts of the others end at once; the owner own ones stay', () => {
    const { model } = setup();
    const seg = (sender: string, tool: 'pen' | 'vanishing') => { model.apply(frame('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] }, end: false }, sender)); };
    seg(ALICE, 'vanishing');
    seg(BOB, 'pen');
    seg(OWNER, 'vanishing');
    model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.3, y: 0.3 }, end: false }, ALICE));
    model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.3, y: 0.3 }, end: false }, OWNER));
    model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 'd', text: textBody() }, ALICE));
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    const v = model.view(OWNER);
    expect(v.strokes.map((l) => [l.drawer, l.open])).toEqual([
      [ALICE, false],
      [OWNER, true],
    ]);
    expect(v.lasers.map((l) => l.drawer)).toEqual([OWNER]);
    expect(v.drafts).toEqual([]);
  });
});

describe('clears', () => {
  it('shape.clear with clearAll (sent by the owner) removes every shape of the screen; without it only the shapes of the sender', () => {
    const { model } = setup();
    model.apply(createShape('a1', shapeBody(), ALICE));
    model.apply(createShape('b1', shapeBody(), BOB));
    model.apply(createShape('o1', shapeBody(), OWNER));
    model.apply(createShape('other-screen', shapeBody(), ALICE, BOB));
    model.apply(createText('t1'));
    model.apply(frame('annotate.shape.clear', { screenOwnerId: OWNER, drawerId: ALICE }, ALICE));
    expect(model.view(OWNER).shapes.map((s) => s.id)).toEqual(['b1', 'o1']);
    // clearAll from anybody but the owner is a forgery
    model.apply(frame('annotate.shape.clear', { screenOwnerId: OWNER, drawerId: BOB, clearAll: true }, BOB));
    expect(model.view(OWNER).shapes.map((s) => s.id)).toEqual(['b1', 'o1']);
    model.apply(frame('annotate.shape.clear', { screenOwnerId: OWNER, drawerId: OWNER, clearAll: true }, OWNER));
    expect(model.view(OWNER).shapes).toEqual([]);
    expect(model.shape(BOB, 'other-screen')).toBeDefined(); // another screen is untouched
    expect(model.text(OWNER, 't1')).toBeDefined(); // texts have their own clear
  });

  it('text.clear is the owner only and removes every text of that screen', () => {
    const { model } = setup();
    model.apply(createText('t1'));
    model.apply(createText('t2', textBody(), BOB));
    model.apply(frame('annotate.text.clear', { screenOwnerId: OWNER }, ALICE));
    expect(model.counts().texts).toBe(2);
    model.apply(frame('annotate.text.clear', { screenOwnerId: OWNER }, OWNER));
    expect(model.counts().texts).toBe(0);
  });

  it('the text delete the hub sends for a departed drawer (no sender) is applied', () => {
    const { model } = setup();
    model.apply(createText('t1'));
    model.apply(frame('annotate.text.delete', { screenOwnerId: OWNER, annotationId: 't1' }, null));
    expect(model.counts().texts).toBe(0);
  });
});

describe('replay of room.joined', () => {
  const stored = (id: string, drawer = ALICE, owner = OWNER) => ({ screenOwnerId: owner, annotationId: id, drawerId: drawer, shape: shapeBody() });
  const storedText = (id: string, drawer = ALICE, owner = OWNER) => ({ screenOwnerId: owner, annotationId: id, drawerId: drawer, text: textBody() });

  it('a late joiner sees what was drawn before it came: shapes, texts and the owners with drawing off, in storing order', () => {
    const { model } = setup();
    model.apply(replayOf(emptyState({ disabled: [BOB], shapes: [stored('a'), stored('b', BOB)], texts: [storedText('t')] })));
    expect(model.view(OWNER).shapes.map((s) => [s.id, s.drawer])).toEqual([
      ['a', ALICE],
      ['b', BOB],
    ]);
    expect(model.text(OWNER, 't')?.body.text).toBe('hello');
    expect(model.allowed(BOB)).toBe(false);
    expect(model.view(BOB).allowed).toBe(false); // an owner with drawing off and nothing drawn yet
  });

  it('it replaces everything, the live layer included (a resume or a breakout move shows the state of the hub)', () => {
    const { model } = setup();
    model.apply(createShape('old'));
    model.apply(frame('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'vanishing', points: [{ x: 0.1, y: 0.1 }] }, end: false }));
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    model.apply(replayOf(emptyState({ shapes: [stored('new')] })));
    expect(model.view(OWNER).shapes.map((s) => s.id)).toEqual(['new']);
    expect(model.view(OWNER).strokes).toEqual([]);
    expect(model.allowed(OWNER)).toBe(true);
    model.apply(replayOf(emptyState()));
    expect(model.counts()).toMatchObject({ shapes: 0, texts: 0 });
    expect(model.owners()).toEqual([]);
  });

  it('entries that cannot be used are left out one by one: sealed without a key, against the rules, repeated, over the safety ceiling', () => {
    const model = new AnnotationModel({ clock: new ManualClock(), limits: { shapes: AnnotateShapesMax, texts: AnnotateTextsMax } });
    const sealed = { enc: 'A256GCM', iv: 'A'.repeat(16), ct: 'B'.repeat(40) };
    const many = Array.from({ length: AnnotateShapesMax + 5 }, (_, i) => stored(`m${String(i)}`));
    model.apply(
      replayOf(
        emptyState({
          shapes: [stored('ok'), { ...stored('sealed'), shape: sealed }, { ...stored('bad'), shape: shapeBody({ color: 'x' }) }, stored('ok'), ...many],
          texts: [{ ...storedText('ts'), text: sealed }, storedText('tok')],
        }),
      ),
    );
    expect(model.counts()).toMatchObject({ shapes: AnnotateShapesMax, texts: 1, unreadable: 2 });
    expect(model.shape(OWNER, 'ok')).toBeDefined();
    expect(model.shape(OWNER, 'sealed')).toBeUndefined();
    expect(model.shape(OWNER, 'bad')).toBeUndefined();
  });

  it('is applied twice without effect on the result (a replay is idempotent)', () => {
    const { model } = setup();
    const ev = replayOf(emptyState({ shapes: [stored('a')], texts: [storedText('t')] }));
    model.apply(ev);
    model.apply(ev);
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 1 });
  });
});

describe('the end of a screen and the departure of a peer', () => {
  it('the owner stops sharing: its annotations, permission and live layer are gone and the view is the empty one', () => {
    const { model } = setup();
    model.apply(createShape('a'));
    model.apply(createText('t'));
    model.apply(frame('annotate.permissions', { screenOwnerId: OWNER, allowed: false }, OWNER));
    model.apply(createShape('b', shapeBody(), ALICE, BOB));
    model.apply({ kind: 'screen_stopped', owner: OWNER, at: 0 });
    expect(model.view(OWNER).shapes).toEqual([]);
    expect(model.allowed(OWNER)).toBe(true);
    expect(model.counts()).toMatchObject({ shapes: 1, texts: 0 });
    expect(model.shape(BOB, 'b')).toBeDefined();
    model.apply({ kind: 'screen_stopped', owner: OWNER, at: 0 }); // idempotent
  });

  it('a peer leaves: its screen goes, its live strokes, laser and drafts go from the other screens, its shapes stay', () => {
    const { model } = setup();
    model.apply(createShape('a', shapeBody(), ALICE, BOB));
    model.apply(frame('annotate.stroke', { screenOwnerId: BOB, stroke: { tool: 'vanishing', points: [{ x: 0.1, y: 0.1 }] }, end: false }, ALICE));
    model.apply(frame('annotate.laser', { screenOwnerId: BOB, point: { x: 0.1, y: 0.1 }, end: false }, ALICE));
    model.apply(frame('annotate.text.draft', { screenOwnerId: BOB, annotationId: 'd', text: textBody() }, ALICE));
    model.apply(createShape('own-screen', shapeBody(), BOB, ALICE));
    model.apply({ kind: 'peer_left', peerId: ALICE, at: 0 });
    expect(model.view(BOB)).toMatchObject({ strokes: [], lasers: [], drafts: [] });
    expect(model.shape(BOB, 'a')?.drawer).toBe(ALICE); // parity: the shapes of a drawer outlive it
    expect(model.shape(ALICE, 'own-screen')).toBeUndefined();
  });
});

describe('the live layer', () => {
  const seg = (model: AnnotationModel, sender: string, points: number, end = false, tool: 'pen' | 'vanishing' = 'vanishing', owner = OWNER) => { model.apply(frame('annotate.stroke', { screenOwnerId: owner, stroke: { tool, points: Array.from({ length: points }, (_, i) => ({ x: i / 200, y: 0.5 })), color: '#123456', width: 0.01 }, end }, sender)); };

  it('segments of one drawer join into one polyline until end; the next segment starts another stroke', () => {
    const { model } = setup();
    seg(model, ALICE, 3);
    seg(model, ALICE, 2);
    expect(model.view(OWNER).strokes).toHaveLength(1);
    expect(model.view(OWNER).strokes[0]?.points).toHaveLength(5);
    seg(model, ALICE, 1, true);
    expect(model.view(OWNER).strokes[0]).toMatchObject({ open: false });
    seg(model, ALICE, 2);
    expect(model.view(OWNER).strokes).toHaveLength(2);
    seg(model, BOB, 2); // another drawer: another polyline
    expect(model.view(OWNER).strokes).toHaveLength(3);
  });

  it('a pen stroke is the preview of a shape: it ends with the stroke, and with the shape of the same drawer', () => {
    const { model } = setup();
    seg(model, ALICE, 3, false, 'pen');
    expect(model.view(OWNER).strokes).toHaveLength(1);
    seg(model, ALICE, 1, true, 'pen');
    expect(model.view(OWNER).strokes).toEqual([]);
    seg(model, ALICE, 3, false, 'pen');
    seg(model, BOB, 3, false, 'pen');
    model.apply(createShape('s'));
    expect(model.view(OWNER).strokes.map((l) => l.drawer)).toEqual([BOB]);
    // vanishing ink is not a preview: the shape does not take it away
    seg(model, ALICE, 3, false, 'vanishing');
    model.apply(createShape('s2'));
    expect(model.view(OWNER).strokes.filter((l) => l.drawer === ALICE)).toHaveLength(1);
  });

  it('vanishing ink disappears VANISH_MS after its last segment (clock injected, one timer)', () => {
    const { model, clock } = setup();
    seg(model, ALICE, 2);
    expect(clock.pending).toBe(1);
    clock.advance(VANISH_MS - 1);
    expect(model.view(OWNER).strokes).toHaveLength(1);
    seg(model, ALICE, 2); // a new segment renews the time
    clock.advance(VANISH_MS - 1);
    expect(model.view(OWNER).strokes).toHaveLength(1);
    clock.advance(1);
    expect(model.view(OWNER).strokes).toEqual([]);
    expect(clock.pending).toBe(0);
    expect(model.timerPending).toBe(false);
  });

  it('a pen preview whose end never came is removed after STROKE_STALE_MS', () => {
    const { model, clock } = setup();
    seg(model, ALICE, 2, false, 'pen');
    clock.advance(STROKE_STALE_MS - 1);
    expect(model.view(OWNER).strokes).toHaveLength(1);
    clock.advance(1);
    expect(model.view(OWNER).strokes).toEqual([]);
  });

  it('the laser keeps the dots of the last second and fades out; end does not cut the trail', () => {
    const { model, clock } = setup();
    const dot = (end = false, sender = ALICE) => { model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.4, y: 0.4 }, end }, sender)); };
    dot();
    clock.advance(600);
    dot();
    expect(model.view(OWNER).lasers[0]?.points).toHaveLength(2);
    clock.advance(500); // the first dot is 1100 ms old
    dot();
    expect(model.view(OWNER).lasers[0]?.points).toHaveLength(2);
    dot(true);
    expect(model.view(OWNER).lasers[0]?.points).toHaveLength(2); // end adds no dot
    clock.advance(LASER_MS);
    expect(model.view(OWNER).lasers).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it('a laser dot is never stored: the replay and the counts know nothing of it', () => {
    const { model } = setup();
    model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.4, y: 0.4 }, end: false }));
    expect(model.counts()).toMatchObject({ shapes: 0, texts: 0 });
    expect(model.view(OWNER).animating).toBe(true);
  });

  it('a text draft is shown until its text arrives, is emptied, or goes stale', () => {
    const { model, clock } = setup();
    const draft = (text: string, sender = ALICE) => { model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 'd1', text: textBody({ text }) }, sender)); };
    draft('he');
    draft('hel');
    expect(model.view(OWNER).drafts.map((d) => d.body.text)).toEqual(['hel']);
    draft('');
    expect(model.view(OWNER).drafts).toEqual([]);
    draft('again');
    model.apply(createText('d1', textBody({ text: 'final' })));
    expect(model.view(OWNER).drafts).toEqual([]);
    model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 'd2', text: textBody() }, ALICE));
    clock.advance(DRAFT_STALE_MS);
    expect(model.view(OWNER).drafts).toEqual([]);
  });

  it('a draft over somebody else text is ignored', () => {
    const { model } = setup();
    model.apply(createText('t1'));
    model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 't1', text: textBody({ text: 'overwrite' }) }, BOB));
    expect(model.view(OWNER).drafts).toEqual([]);
    // the drawer editing its own text is fine
    model.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: 't1', text: textBody({ text: 'editing' }) }, ALICE));
    expect(model.view(OWNER).drafts).toHaveLength(1);
  });

  it('the live layer is bounded: strokes per screen, points per stroke, dots per drawer, drafts per screen', () => {
    const { model } = setup();
    for (let i = 0; i < LIVE_STROKES_MAX + 10; i++) {
      seg(model, ALICE, 1, true); // each one ended: the next starts a new stroke
    }
    expect(model.view(OWNER).strokes).toHaveLength(LIVE_STROKES_MAX);
    const { model: m2 } = setup();
    for (let i = 0; i < 30; i++) seg(m2, ALICE, 128);
    expect(m2.view(OWNER).strokes[0]?.points).toHaveLength(LIVE_POINTS_MAX);
    expect(m2.view(OWNER).strokes[0]?.open).toBe(false);
    const { model: m3, clock } = setup();
    for (let i = 0; i < LASER_DOTS_MAX + 20; i++) {
      m3.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.1, y: 0.1 }, end: false }));
      clock.advance(1);
    }
    expect(m3.view(OWNER).lasers[0]?.points.length).toBeLessThanOrEqual(LASER_DOTS_MAX);
    for (let i = 0; i < DRAFTS_MAX + 5; i++) m3.apply(frame('annotate.text.draft', { screenOwnerId: OWNER, annotationId: `d${String(i)}`, text: textBody() }));
    expect(m3.view(OWNER).drafts).toHaveLength(DRAFTS_MAX);
  });

  it('stroke defaults: a stroke with no colour or width takes the defaults, and a segment with a width of 0 keeps the width', () => {
    const { model } = setup();
    model.apply(frame('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'vanishing', points: [{ x: 0.1, y: 0.1 }] }, end: false }));
    const l = model.view(OWNER).strokes[0];
    expect(l?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(l?.width).toBeGreaterThan(0);
  });
});

describe('views and notifications', () => {
  it('a view is the same object until its screen changes; another screen changing does not touch it', () => {
    const { model } = setup();
    model.apply(createShape('a'));
    const v = model.view(OWNER);
    expect(model.view(OWNER)).toBe(v);
    model.apply(createShape('b', shapeBody(), ALICE, BOB));
    expect(model.view(OWNER)).toBe(v);
    model.apply(createShape('c'));
    expect(model.view(OWNER)).not.toBe(v);
    expect(model.view(OWNER).rev).toBeGreaterThan(v.rev);
    expect(model.view('nobody')).toBe(model.view('somebody-else'));
  });

  it('one event, one notification (a replay of many entries notifies once); listeners are removed on unsubscribe and dispose', () => {
    const { model } = setup();
    let n = 0;
    const off = model.subscribe(() => {
      n++;
    });
    model.apply(replayOf(emptyState({ shapes: Array.from({ length: 20 }, (_, i) => ({ screenOwnerId: OWNER, annotationId: `s${String(i)}`, drawerId: ALICE, shape: shapeBody() })) })));
    expect(n).toBe(1);
    model.apply(createShape('x'));
    expect(n).toBe(2);
    off();
    model.apply(createShape('y'));
    expect(n).toBe(2);
    let m = 0;
    model.subscribe(() => {
      m++;
    });
    model.dispose();
    model.apply(createShape('z'));
    expect(m).toBe(0);
  });

  it('dispose removes the timer and the state; a frame after it is ignored', () => {
    const { model, clock } = setup();
    model.apply(frame('annotate.laser', { screenOwnerId: OWNER, point: { x: 0.4, y: 0.4 }, end: false }));
    expect(clock.pending).toBe(1);
    model.dispose();
    expect(clock.pending).toBe(0);
    model.apply(createShape('late'));
    expect(model.counts().shapes).toBe(0);
    model.dispose(); // idempotent
  });
});
