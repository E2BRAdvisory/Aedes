/** Helpers of the tool tests (not imported by production code): a recording canvas context, a fake API and builders. */
import { vi } from 'vitest';

import type { AnnotateResult, Rect, ScreenView, ShapeItem, TextItem } from '../../../app/services';
import type { TextBody } from '../../../core/signaling/protocol.gen';
import type { Brush, GestureApi, GestureContext } from './types';

export const OWNER = '0190a5c2-7e00-7000-8000-000000000001';
export const ME = '0190a5c2-7e00-7000-8000-000000000002';
export const OTHER = '0190a5c2-7e00-7000-8000-000000000003';

export const RECT: Rect = { x: 0, y: 0, width: 1000, height: 500 };

export const measure = (text: string): number => text.length * 10;

export const shape = (id: string, over: Partial<ShapeItem> = {}): ShapeItem => ({
  kind: 'shape',
  id,
  owner: OWNER,
  drawer: ME,
  tool: 'pencil',
  color: '#ff0000',
  width: 0.01,
  points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }],
  seq: 1,
  ...over,
});

export const body = (over: Partial<TextBody> = {}): TextBody => ({
  text: 'hello world',
  x: 0.2,
  y: 0.4,
  color: '#00ff00',
  fontSize: 16,
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  boxWidth: 0.3,
  textAlign: 'left',
  backgroundColor: 'transparent',
  rotation: 0,
  ...over,
});

export const text = (id: string, over: Partial<TextItem> = {}): TextItem => ({ kind: 'text', id, owner: OWNER, drawer: ME, body: body(), seq: 2, ...over });

export const viewOf = (over: Partial<ScreenView> = {}): ScreenView => ({
  owner: OWNER,
  allowed: true,
  rev: 1,
  shapes: [],
  texts: [],
  strokes: [],
  lasers: [],
  drafts: [],
  animating: false,
  ...over,
});

/** A canvas context that logs what is called and set, in order. */
export function recorder(): { ctx: CanvasRenderingContext2D; log: string[] } {
  const log: string[] = [];
  const values = new Map<string, unknown>();
  const ctx = new Proxy({}, {
    get(_t, key) {
      const k = String(key);
      if (k === 'measureText') return (t: string) => ({ width: measure(t) });
      if (values.has(k)) return values.get(k);
      return (...args: unknown[]) => {
        log.push(`${k}(${args.map((a) => (typeof a === 'number' ? String(Math.round(a * 100) / 100) : String(a))).join(',')})`);
      };
    },
    set(_t, key, value) {
      values.set(String(key), value);
      log.push(`${String(key)}=${typeof value === 'number' ? String(Math.round(value * 100) / 100) : String(value)}`);
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, log };
}

const OK: AnnotateResult = { ok: true };

export function fakeApi(over: Partial<GestureApi> = {}): { api: GestureApi; calls: string[] } {
  const calls: string[] = [];
  const rec = (name: string, res: unknown = OK) =>
    vi.fn((...args: unknown[]) => {
      calls.push(`${name}:${JSON.stringify(args.slice(1))}`);
      return Promise.resolve(res);
    });
  const api: GestureApi = {
    selfId: () => ME,
    canEdit: () => true,
    beginStroke: vi.fn(() => null),
    laser: vi.fn((_o, p) => {
      calls.push(`laser:${JSON.stringify(p)}`);
    }),
    laserEnd: vi.fn((_o, p) => {
      calls.push(`laserEnd:${JSON.stringify(p)}`);
    }),
    createShape: rec('createShape') as GestureApi['createShape'],
    moveShape: rec('moveShape') as GestureApi['moveShape'],
    moveText: rec('moveText') as GestureApi['moveText'],
    deleteShape: rec('deleteShape') as GestureApi['deleteShape'],
    deleteText: rec('deleteText') as GestureApi['deleteText'],
    ...over,
  };
  return { api, calls };
}

export function gestureCtx(api: GestureApi, view: ScreenView, over: Partial<GestureContext> = {}): GestureContext & { failures: string[]; chosen: string | null; opened: unknown[] } {
  const state = { failures: [] as string[], selected: null as string | null, opened: [] as unknown[] };
  const brush: Brush = { color: '#112233', width: 0.006 };
  const ctx: GestureContext = {
    api,
    owner: OWNER,
    brush,
    view: () => view,
    rect: () => RECT,
    measure,
    select: (id) => {
      state.selected = id;
    },
    selected: () => state.selected,
    openText: (at) => {
      state.opened.push(at);
    },
    failed: (code) => {
      state.failures.push(code);
    },
    ...over,
  };
  Object.defineProperties(ctx, {
    failures: { get: () => state.failures },
    chosen: { get: () => state.selected },
    opened: { get: () => state.opened },
  });
  return ctx as never;
}
