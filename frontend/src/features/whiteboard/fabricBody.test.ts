import { describe, expect, it } from 'vitest';

import { WbNestedTypes } from '../../core/signaling/protocol.gen';
import { toFabricBody } from './fabricBody';

describe('toFabricBody', () => {
  it('restores the canonical names of nested classes that the wire lower-cases (a group would not build otherwise)', () => {
    const wire = {
      type: 'group',
      layoutManager: { type: 'layoutmanager', strategy: 'fit-content' },
      shadow: { type: 'shadow', blur: 3 },
      objects: [{ type: 'rect', fill: { type: 'linear', coords: {} }, filters: [{ type: 'grayscale' }, { type: 'huerotation', rotation: 1 }] }],
    };
    const out = toFabricBody(wire);
    expect(out).toEqual({
      type: 'group',
      layoutManager: { type: 'layoutManager', strategy: 'fit-content' },
      shadow: { type: 'shadow', blur: 3 },
      objects: [{ type: 'rect', fill: { type: 'linear', coords: {} }, filters: [{ type: 'Grayscale' }, { type: 'HueRotation', rotation: 1 }] }],
    });
  });

  it('leaves object classes alone (Fabric resolves their lower-case aliases) and never touches the input', () => {
    const wire = Object.freeze({ type: 'i-text', text: 'type: layoutmanager', objects: Object.freeze([Object.freeze({ type: 'path', path: [['M', 0, 0]] })]) });
    const out = toFabricBody(wire);
    expect(out).toEqual(wire);
    expect(out).not.toBe(wire);
    expect(out['objects']).not.toBe(wire.objects);
  });

  it('no object class of the contract collides with a nested name (the rename is safe at any depth)', () => {
    const nested = new Set(WbNestedTypes.map((n) => n.toLowerCase()));
    for (const object of ['rect', 'circle', 'ellipse', 'triangle', 'line', 'polyline', 'polygon', 'path', 'i-text', 'textbox', 'text', 'image', 'group', 'activeselection']) expect(nested.has(object), object).toBe(false);
  });
});
