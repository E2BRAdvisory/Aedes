/**
 * The annotations over the relay codec of `#clavis`: the codec seals what leaves and opens what arrives, the model sees plaintext.
 * These tests run the REAL codec and key against the model of P5-T08: a body that cannot be opened never breaks it.
 */
import { describe, expect, it } from 'vitest';

import { ClavisKey } from '../../crypto/clavis';
import { createSealingRelayCodec } from '../../signaling/codec';
import { isSealedShape } from '../../signaling/payloads';
import type { ClientToServer, ServerToClient } from '../../signaling/protocol.gen';
import { AnnotationModel } from './model';
import { ALICE, BOB, OWNER, emptyState, shapeBody, textBody } from './testing';
import type { AnnotateInbound } from './types';

const ROOM = 'ae-room-1';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const rawKey = (seed: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (i + seed) & 0xff);

const frame = (type: string, payload: unknown): ClientToServer => ({ id: ID, type, payload, timestamp: 1 }) as unknown as ClientToServer;
const deliver = (f: ClientToServer, sender = ALICE): ServerToClient => ({ ...f, senderId: sender }) as unknown as ServerToClient;

async function codecs() {
  const mine = createSealingRelayCodec(await ClavisKey.derive(rawKey(1), ROOM));
  const other = createSealingRelayCodec(await ClavisKey.derive(rawKey(2), ROOM));
  return { mine, other };
}

/** What the bindings do with an opened frame. */
const asInbound = (m: ServerToClient): AnnotateInbound => ({ kind: 'frame', type: m.type, senderId: m.senderId, payload: m.payload, at: 0 }) as unknown as AnnotateInbound;

describe('a stored annotation travels sealed and arrives opened', () => {
  it('shape.create: the wire carries a wrapper, the receiver opens it with the binding screenOwnerId:annotationId, the model stores the plaintext', async () => {
    const { mine } = await codecs();
    const out = (await mine.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody() }))) as unknown as { payload: { shape: unknown } };
    expect(isSealedShape(out.payload.shape)).toBe(true);
    expect(JSON.stringify(out)).not.toContain('#ff0000');
    const opened = await mine.unwrap?.(deliver(out as unknown as ClientToServer));
    expect(opened).not.toBeNull();
    const model = new AnnotationModel();
    if (opened) model.apply(asInbound(opened));
    expect(model.shape(OWNER, 's1')).toMatchObject({ color: '#ff0000', drawer: ALICE });
  });

  it('text, stroke, laser, move and update are sealed too; delete and clear carry no body', async () => {
    const { mine } = await codecs();
    for (const [type, payload, member] of [
      ['annotate.text.create', { screenOwnerId: OWNER, annotationId: 't', text: textBody() }, 'text'],
      ['annotate.text.update', { screenOwnerId: OWNER, annotationId: 't', text: textBody() }, 'text'],
      ['annotate.text.draft', { screenOwnerId: OWNER, annotationId: 't', text: textBody({ text: '' }) }, 'text'],
      ['annotate.text.move', { screenOwnerId: OWNER, annotationId: 't', pos: { x: 0.1, y: 0.2 } }, 'pos'],
      ['annotate.shape.move', { screenOwnerId: OWNER, annotationId: 's', points: shapeBody().points }, 'points'],
      ['annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'pen', points: [{ x: 0.1, y: 0.1 }] }, end: false }, 'stroke'],
      ['annotate.laser', { screenOwnerId: OWNER, point: { x: 0.1, y: 0.1 }, end: false }, 'point'],
    ] as const) {
      const out = (await mine.wrap?.(frame(type, payload))) as unknown as { payload: Record<string, unknown> };
      expect(isSealedShape(out.payload[member]), type).toBe(true);
      const back = await mine.unwrap?.(deliver(out as unknown as ClientToServer));
      expect((back?.payload as unknown as Record<string, unknown>)[member], type).toEqual((payload as Record<string, unknown>)[member]);
    }
    const del = frame('annotate.shape.delete', { screenOwnerId: OWNER, annotationId: 's' });
    expect(await mine.wrap?.(del)).toEqual(del);
  });
});

describe('a body that does not open does not break the model', () => {
  it('a wrong key drops the frame (the receiver never sees it); the model keeps what it had', async () => {
    const { mine, other } = await codecs();
    const model = new AnnotationModel();
    const good = await mine.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody() }));
    const foreign = await other.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's2', shape: shapeBody() }));
    for (const f of [good, foreign]) {
      const opened = f ? await mine.unwrap?.(deliver(f)) : null;
      if (opened) model.apply(asInbound(opened));
    }
    expect(model.counts()).toMatchObject({ shapes: 1 });
    expect(model.shape(OWNER, 's2')).toBeUndefined();
  });

  it('a ciphertext moved to another annotation id (the server swaps slots) does not open', async () => {
    const { mine } = await codecs();
    const out = (await mine.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody() }))) as unknown as { payload: Record<string, unknown> };
    const moved = { ...out, payload: { ...out.payload, annotationId: 'other' } };
    expect(await mine.unwrap?.(deliver(moved as unknown as ClientToServer))).toBeNull();
  });

  it('plaintext where a key is expected is refused (no downgrade by the server or a peer)', async () => {
    const { mine } = await codecs();
    expect(await mine.unwrap?.(deliver(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody() })))).toBeNull();
  });

  it('a replay with an entry nobody can open keeps the others, in order, and the model counts what it has', async () => {
    const { mine, other } = await codecs();
    const seal = async (key: typeof mine, id: string, body: unknown) => ((await key.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: id, shape: body }))) as unknown as { payload: { shape: unknown } }).payload.shape;
    const state = emptyState({
      shapes: [
        { screenOwnerId: OWNER, annotationId: 'a', drawerId: ALICE, shape: (await seal(mine, 'a', shapeBody())) as never },
        { screenOwnerId: OWNER, annotationId: 'b', drawerId: BOB, shape: (await seal(other, 'b', shapeBody())) as never },
        { screenOwnerId: OWNER, annotationId: 'c', drawerId: BOB, shape: (await seal(mine, 'c', shapeBody())) as never },
      ],
    });
    const joined = { id: ID, type: 'room.joined', payload: { annotations: state }, timestamp: 1 } as unknown as ServerToClient;
    const opened = await mine.unwrap?.(joined);
    const model = new AnnotationModel();
    model.apply({ kind: 'replay', state: (opened?.payload as unknown as { annotations: typeof state }).annotations, at: 0 });
    expect(model.view(OWNER).shapes.map((s) => s.id)).toEqual(['a', 'c']);
  });

  it('without a key in the room a sealed body that reaches the model is counted as unreadable, not drawn', async () => {
    const { mine } = await codecs();
    const out = (await mine.wrap?.(frame('annotate.shape.create', { screenOwnerId: OWNER, annotationId: 's1', shape: shapeBody() }))) as unknown as ClientToServer;
    const model = new AnnotationModel();
    model.apply(asInbound(deliver(out)));
    expect(model.counts()).toMatchObject({ shapes: 0, unreadable: 1 });
  });
});
