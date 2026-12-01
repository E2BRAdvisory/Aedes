import { WbNestedTypes } from '../../core/signaling/protocol.gen';

/**
 * The body of a board object as Fabric wants it. The model keeps every `type` in lower case (the rule of the wire, and what the
 * hub's snapshot carries); Fabric registers its OBJECT classes under lower-case aliases too (`rect`, `i-text`, `group`), but its
 * nested classes under their own names (`layoutManager` of a group, `Shadow`, the filters `Grayscale`, `Blur`, ...), so a group
 * round-tripped through the wire would fail with "No class registered for layoutmanager". The names come from the shared
 * contract list (`WbNestedTypes`); everything else is left as it is. Returns a deep copy: Fabric may mutate what it is given.
 */
const CANONICAL = new Map(WbNestedTypes.map((name) => [name.toLowerCase(), name]));

function fix(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fix);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'type' && typeof v === 'string') out[key] = CANONICAL.get(v.toLowerCase()) ?? v;
    else out[key] = fix(v);
  }
  return out;
}

export function toFabricBody(body: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return fix(body) as Record<string, unknown>;
}
