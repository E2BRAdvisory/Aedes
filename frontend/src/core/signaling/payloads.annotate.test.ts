/** Validation of the annotate.* frames on the receiving side (P5-T08): the model consumes them, so they are checked in full. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeFrame } from './codec';
import { S2C_PAYLOAD_CHECKS, SHAPE_ONLY_TYPES, validationLevel } from './payloads';
import { AnnotateShapePointsMax, AnnotateStrokePointsMax, type S2CMessageType } from './protocol.gen';

const GOLDEN = join(import.meta.dirname, '../../../../backend/internal/protocol/testdata/golden/s2c');
const PEER = '0190a5c2-7e00-7000-8000-000000000002';
const ID = '0190a5c2-7e00-7000-8000-0000000000a1';
const OWNER = '0190a5c2-7e00-7000-8000-000000000001';

const TYPES: S2CMessageType[] = [
  'annotate.permissions', 'annotate.stroke', 'annotate.laser', 'annotate.shape.create', 'annotate.shape.restore', 'annotate.shape.move',
  'annotate.shape.delete', 'annotate.shape.clear', 'annotate.text.draft', 'annotate.text.create', 'annotate.text.restore',
  'annotate.text.update', 'annotate.text.move', 'annotate.text.delete', 'annotate.text.clear',
];

const golden = (type: string, name: string): string => readFileSync(join(GOLDEN, type, `${name}.json`), 'utf8');
const frame = (type: string, payload: unknown): string => JSON.stringify({ id: ID, type, roomId: 'progetto-alpha', senderId: PEER, payload, timestamp: 1 });
const ok = (type: string, payload: unknown): boolean => decodeFrame(frame(type, payload)).ok;

const pt = (x = 0.5, y = 0.5) => ({ x, y });
const shape = (over: Record<string, unknown> = {}) => ({ tool: 'pencil', color: '#ff0000', width: 0.01, points: [pt(0.1, 0.1), pt(0.9, 0.9)], ...over });
const text = (over: Record<string, unknown> = {}) => ({
  text: 'hi', x: 0.1, y: 0.2, color: '#00ff00', fontSize: 16, bold: false, italic: false, underline: false, strikethrough: false,
  boxWidth: 0.3, textAlign: 'left', backgroundColor: 'transparent', rotation: 0, ...over,
});
const sealed = { enc: 'A256GCM', iv: 'A'.repeat(16), ct: 'B'.repeat(40), kid: '0123abcd' };
const ref = { screenOwnerId: OWNER, annotationId: 'a:1' };

describe('annotate.* frames are validated in full', () => {
  it('none of them is shape-only any more, and every one has a check', () => {
    for (const t of TYPES) {
      expect(validationLevel(t), t).toBe('full');
      expect(SHAPE_ONLY_TYPES).not.toContain(t);
      expect(S2C_PAYLOAD_CHECKS[t], t).toBeTypeOf('function');
    }
  });

  it.each(TYPES)('%s: the golden fixtures of the hub decode, the invalid ones do not', (type) => {
    for (const name of ['valid-min', 'valid-unknown-member']) expect(decodeFrame(golden(type, name)).ok, `${type}/${name}`).toBe(true);
    expect(decodeFrame(golden(type, 'invalid-member-wrong-type')).ok, `${type}/invalid-member-wrong-type`).toBe(false);
  });

  it('stroke: tool, 1..128 points inside the unit square, colour, width (0 or absent = none), a sealed body by shape', () => {
    const s = (stroke: unknown) => ok('annotate.stroke', { screenOwnerId: OWNER, stroke, end: false });
    expect(s({ tool: 'pen', points: [pt()] })).toBe(true);
    expect(s({ tool: 'vanishing', points: [pt()], color: '#a1B2c3', width: 0 })).toBe(true);
    expect(s({ tool: 'pen', points: Array.from({ length: AnnotateStrokePointsMax }, () => pt()) })).toBe(true);
    expect(s(sealed)).toBe(true);
    for (const bad of [
      { tool: 'laser', points: [pt()] },
      { tool: 'pen', points: [] },
      { tool: 'pen', points: Array.from({ length: AnnotateStrokePointsMax + 1 }, () => pt()) },
      { tool: 'pen', points: [pt(1.01, 0)] },
      { tool: 'pen', points: [pt(-0.01, 0)] },
      { tool: 'pen', points: [{ x: 0.1 }] },
      { tool: 'pen', points: [pt()], color: 'red' },
      { tool: 'pen', points: [pt()], width: 0.06 },
      { tool: 'pen', points: [pt()], width: 0.0001 },
      { ...sealed, iv: 'short' },
      {},
    ]) {
      expect(s(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    expect(ok('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'pen', points: [pt()] } })).toBe(false); // end is required
    expect(ok('annotate.stroke', { screenOwnerId: 'not-a-peer', stroke: { tool: 'pen', points: [pt()] }, end: true })).toBe(false);
    expect(ok('annotate.stroke', { screenOwnerId: OWNER, stroke: { tool: 'pen', points: [pt()] }, end: true, drawerId: 'x' })).toBe(false);
  });

  it('laser: exactly a point in the unit square, or a sealed one', () => {
    const l = (point: unknown) => ok('annotate.laser', { screenOwnerId: OWNER, point, end: false });
    expect(l(pt(0, 1))).toBe(true);
    expect(l(sealed)).toBe(true);
    for (const bad of [pt(2, 0), [pt()], { x: 'a', y: 1 }, null, 3]) expect(l(bad)).toBe(false);
  });

  it('shape create/restore: tool, colour, width 0.001..0.05, 2..2048 points; restore needs the drawer', () => {
    const c = (s: unknown, drawerId?: string) => ok('annotate.shape.create', { ...ref, shape: s, ...(drawerId ? { drawerId } : {}) });
    expect(c(shape())).toBe(true);
    expect(c(shape({ tool: 'arrow', width: 0.05 }), PEER)).toBe(true);
    expect(c(shape({ width: 0.001 }))).toBe(true);
    expect(c(sealed)).toBe(true);
    for (const bad of [
      shape({ tool: 'brush' }), shape({ color: '#fff' }), shape({ width: 0 }), shape({ width: 0.051 }), shape({ points: [pt()] }),
      shape({ points: Array.from({ length: AnnotateShapePointsMax + 1 }, () => pt()) }), shape({ points: [pt(), pt(0.5, 2)] }), { tool: 'pencil' },
    ]) {
      expect(c(bad), JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
    expect(ok('annotate.shape.create', { ...ref, annotationId: 'bad id!', shape: shape() })).toBe(false);
    expect(ok('annotate.shape.create', { ...ref, annotationId: 'x'.repeat(101), shape: shape() })).toBe(false);
    expect(ok('annotate.shape.restore', { ...ref, shape: shape(), drawerId: PEER })).toBe(true);
    expect(ok('annotate.shape.restore', { ...ref, shape: shape() })).toBe(false);
    expect(ok('annotate.text.restore', { ...ref, text: text() })).toBe(false);
    expect(ok('annotate.text.restore', { ...ref, text: text(), drawerId: PEER })).toBe(true);
  });

  it('shape move: 2..2048 points or a sealed array wrapper; text move: a point', () => {
    expect(ok('annotate.shape.move', { ...ref, points: [pt(), pt()] })).toBe(true);
    expect(ok('annotate.shape.move', { ...ref, points: sealed })).toBe(true);
    expect(ok('annotate.shape.move', { ...ref, points: [pt()] })).toBe(false);
    expect(ok('annotate.shape.move', { ...ref, points: [pt(), pt(3, 3)] })).toBe(false);
    expect(ok('annotate.text.move', { ...ref, pos: pt() })).toBe(true);
    expect(ok('annotate.text.move', { ...ref, pos: sealed })).toBe(true);
    expect(ok('annotate.text.move', { ...ref, pos: pt(0, 5) })).toBe(false);
  });

  it('text: 1..1000 code points (a draft may be empty), the closed sets of font size and rotation, widths, alignment and colours', () => {
    const c = (t: unknown) => ok('annotate.text.create', { ...ref, text: t });
    expect(c(text())).toBe(true);
    expect(c(text({ text: 'x'.repeat(1000) }))).toBe(true);
    expect(c(text({ text: '😀'.repeat(1000) }))).toBe(true); // code points, not UTF-16 units
    expect(c(text({ backgroundColor: '#112233', rotation: -45, fontSize: 32, boxWidth: 0.8, textAlign: 'right' }))).toBe(true);
    expect(c(sealed)).toBe(true);
    for (const bad of [
      text({ text: '' }), text({ text: 'x'.repeat(1001) }), text({ fontSize: 14 }), text({ rotation: 10 }), text({ boxWidth: 0.1 }), text({ boxWidth: 0.81 }),
      text({ textAlign: 'justify' }), text({ backgroundColor: 'red' }), text({ color: 'transparent' }), text({ x: 1.1 }), text({ bold: 'yes' }),
      { ...text(), underline: undefined },
    ]) {
      expect(c(bad), JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
    expect(ok('annotate.text.draft', { ...ref, text: text({ text: '' }) })).toBe(true);
    expect(ok('annotate.text.update', { ...ref, text: text({ text: '' }) })).toBe(false);
  });

  it('delete, clear and permissions: ids are structural and always plaintext', () => {
    expect(ok('annotate.shape.delete', ref)).toBe(true);
    expect(ok('annotate.text.delete', { screenOwnerId: OWNER })).toBe(false);
    expect(ok('annotate.shape.clear', { screenOwnerId: OWNER, drawerId: PEER, clearAll: true })).toBe(true);
    expect(ok('annotate.text.clear', { screenOwnerId: OWNER })).toBe(true);
    expect(ok('annotate.shape.clear', { screenOwnerId: OWNER, clearAll: 'yes' })).toBe(false);
    expect(ok('annotate.permissions', { screenOwnerId: OWNER, allowed: false })).toBe(true);
    expect(ok('annotate.permissions', { screenOwnerId: OWNER })).toBe(false);
  });
});
