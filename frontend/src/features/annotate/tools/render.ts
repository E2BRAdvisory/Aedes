/**
 * Paints a screen's annotations on a canvas: stored shapes and texts in storing order, the live layer (strokes in progress, vanishing
 * ink fading, laser trail, text drafts), the ghost of a gesture and the selection. The same function paints the overlay and the export
 * (PNG, PDF), so what is exported is what was seen.
 *
 * Text of a peer is drawn with `fillText` (text, never markup). Chrome colours (selection, laser) come from the tokens, resolved by the caller
 * (`readTheme`); the colours of the annotations are the data of the annotation.
 */
import { annotateTimings, type LaserTrail, type LiveStroke, type Pt, type Rect, type ScreenView, type ShapeItem, type TextDraft, type TextItem } from '../../../app/services';
import { HIGHLIGHTER_ALPHA } from './palette';
import { boxOf, outlineOf } from './geometry';
import { cornersOf, layoutText, type Measure } from './textLayout';
import { NO_PREVIEW, type Preview } from './types';

export interface Theme {
  /** Verde Ossidiana: the selection and the laser. */
  readonly accent: string;
}

export interface RenderOptions {
  readonly theme: Theme;
  readonly now: number;
  readonly preview?: Preview | undefined;
  readonly selected?: string | null | undefined;
  /** Draw the live layer (strokes, laser, drafts): false for an export. */
  readonly live?: boolean | undefined;
}

type Ctx = CanvasRenderingContext2D;

const px = (p: Pt, r: Rect): Pt => ({ x: r.x + p.x * r.width, y: r.y + p.y * r.height });
const lineWidth = (w: number, r: Rect): number => Math.max(1, w * r.width);

function path(ctx: Ctx, pts: readonly Pt[], r: Rect, closed: boolean): void {
  ctx.beginPath();
  pts.forEach((p, i) => {
    const q = px(p, r);
    if (i === 0) ctx.moveTo(q.x, q.y);
    else ctx.lineTo(q.x, q.y);
  });
  if (closed) ctx.closePath();
}

function arrowHead(ctx: Ctx, tail: Pt, head: Pt, w: number, r: Rect): void {
  const a = px(tail, r);
  const b = px(head, r);
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const len = Math.max(10, w * 4);
  for (const side of [-1, 1]) {
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - len * Math.cos(angle + (side * Math.PI) / 7), b.y - len * Math.sin(angle + (side * Math.PI) / 7));
    ctx.stroke();
  }
}

function drawShape(ctx: Ctx, s: ShapeItem, r: Rect, alpha = 1): void {
  const o = outlineOf(s);
  if (o.points.length === 0) return;
  const highlighter = s.tool === 'highlighter';
  const w = lineWidth(s.width, r); // a highlighter is stored with its final (wide) width
  ctx.save();
  ctx.globalAlpha = alpha * (highlighter ? HIGHLIGHTER_ALPHA : 1);
  ctx.strokeStyle = s.color;
  ctx.lineWidth = w;
  ctx.lineCap = highlighter ? 'butt' : 'round';
  ctx.lineJoin = 'round';
  if (o.points.length === 1 || (o.points.length === 2 && o.points[0]?.x === o.points[1]?.x && o.points[0]?.y === o.points[1]?.y && !o.closed)) {
    // a dot: a round cap on a zero length line draws nothing in some engines, so paint the disc
    const c = px(o.points[0] ?? { x: 0, y: 0 }, r);
    ctx.beginPath();
    ctx.arc(c.x, c.y, w / 2, 0, Math.PI * 2);
    ctx.fillStyle = s.color;
    ctx.fill();
  } else {
    path(ctx, o.points, r, o.closed);
    ctx.stroke();
    if (s.tool === 'arrow') {
      const [a, b] = [o.points[0], o.points[1]];
      if (a !== undefined && b !== undefined) arrowHead(ctx, a, b, w, r);
    }
  }
  ctx.restore();
}

function drawText(ctx: Ctx, t: TextItem | { body: TextItem['body'] }, r: Rect, measure: Measure, alpha: number): void {
  const b = t.body;
  const l = layoutText(b, r, measure);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(l.x + l.width / 2, l.y + l.height / 2);
  ctx.rotate(l.angle);
  ctx.translate(-l.width / 2, -l.height / 2);
  if (b.backgroundColor !== 'transparent') {
    ctx.fillStyle = b.backgroundColor;
    ctx.fillRect(0, 0, l.width, l.height);
  }
  ctx.fillStyle = b.color;
  ctx.strokeStyle = b.color;
  ctx.font = l.font;
  ctx.textBaseline = 'top';
  ctx.textAlign = b.textAlign;
  const ax = b.textAlign === 'left' ? l.padding : b.textAlign === 'right' ? l.width - l.padding : l.width / 2;
  l.lines.forEach((line, i) => {
    const y = l.padding + i * l.lineHeight;
    ctx.fillText(line, ax, y);
    if (b.underline || b.strikethrough) {
      const w = measure(line, l.font);
      const x0 = b.textAlign === 'left' ? ax : b.textAlign === 'right' ? ax - w : ax - w / 2;
      ctx.lineWidth = Math.max(1, l.fontPx / 14);
      for (const yy of [b.underline ? y + l.fontPx * 1.05 : null, b.strikethrough ? y + l.fontPx * 0.55 : null]) {
        if (yy === null) continue;
        ctx.beginPath();
        ctx.moveTo(x0, yy);
        ctx.lineTo(x0 + w, yy);
        ctx.stroke();
      }
    }
  });
  ctx.restore();
}

function drawStroke(ctx: Ctx, l: LiveStroke, r: Rect, now: number): void {
  if (l.points.length === 0) return;
  const fade = l.tool === 'vanishing' ? Math.min(1, Math.max(0, (l.expiresAt - now) / annotateTimings.fadeMs)) : 1;
  if (fade <= 0) return;
  ctx.save();
  ctx.globalAlpha = fade;
  ctx.strokeStyle = l.color;
  ctx.fillStyle = l.color;
  ctx.lineWidth = lineWidth(l.width, r);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (l.points.length === 1) {
    const c = px(l.points[0] ?? { x: 0, y: 0 }, r);
    ctx.beginPath();
    ctx.arc(c.x, c.y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    path(ctx, l.points, r, false);
    ctx.stroke();
  }
  ctx.restore();
}

function drawLaser(ctx: Ctx, l: LaserTrail, r: Rect, now: number, accent: string): void {
  ctx.save();
  ctx.fillStyle = accent;
  ctx.strokeStyle = accent;
  ctx.lineCap = 'round';
  ctx.lineWidth = 2;
  const dots = l.points;
  for (let i = 0; i < dots.length; i++) {
    const d = dots[i];
    if (d === undefined) continue;
    const age = Math.min(1, Math.max(0, (now - d.at) / annotateTimings.laserMs));
    ctx.globalAlpha = 1 - age;
    const c = px(d, r);
    const prev = dots[i - 1];
    if (prev !== undefined) {
      const p = px(prev, r);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(c.x, c.y);
      ctx.stroke();
    }
    if (i === dots.length - 1) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, 7, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/** Outline of the selected annotation. */
function drawSelection(ctx: Ctx, view: ScreenView, id: string, r: Rect, measure: Measure, accent: string): void {
  const s = view.shapes.find((x) => x.id === id);
  const t = view.texts.find((x) => x.id === id);
  ctx.save();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 4]);
  if (s !== undefined) {
    const pts = outlineOf(s).points;
    const a = pts[0];
    if (a !== undefined) {
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const bb = boxOf({ x: Math.min(...xs), y: Math.min(...ys) }, { x: Math.max(...xs), y: Math.max(...ys) });
      const p0 = px({ x: bb.x0, y: bb.y0 }, r);
      const p1 = px({ x: bb.x1, y: bb.y1 }, r);
      ctx.strokeRect(p0.x - 4, p0.y - 4, p1.x - p0.x + 8, p1.y - p0.y + 8);
    }
  } else if (t !== undefined) {
    const c = cornersOf(layoutText(t.body, r, measure));
    ctx.beginPath();
    c.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
}

/** One measure function per context, so that the line cache of `textLayout` (keyed by it) survives from one paint to the next. */
const MEASURES = new WeakMap<object, Measure>();
function measureOf(ctx: Ctx): Measure {
  let m = MEASURES.get(ctx);
  if (m === undefined) {
    m = (text, font) => {
      ctx.save();
      ctx.font = font;
      const w = ctx.measureText(text).width;
      ctx.restore();
      return w;
    };
    MEASURES.set(ctx, m);
  }
  return m;
}

/** Paints `view` into the content rectangle `rect` of the context (pixels). */
export function drawAnnotations(ctx: Ctx, view: ScreenView, rect: Rect, o: RenderOptions): void {
  const measure = measureOf(ctx);
  const preview = o.preview ?? NO_PREVIEW;
  const exporting = o.live === false;
  const stored = [...view.shapes, ...view.texts].filter((i) => !preview.hidden.has(i.id)).sort((a, b) => a.seq - b.seq);
  for (const item of stored) {
    if (item.kind === 'shape') drawShape(ctx, item, rect);
    else drawText(ctx, item, rect, measure, 1);
  }
  for (const s of preview.shapes) drawShape(ctx, s, rect, 0.85);
  for (const t of preview.texts) drawText(ctx, t, rect, measure, 0.85);
  if (!exporting) {
    for (const d of view.drafts satisfies readonly TextDraft[]) drawText(ctx, d, rect, measure, 0.6);
    for (const l of view.strokes) drawStroke(ctx, l, rect, o.now);
    for (const l of view.lasers) drawLaser(ctx, l, rect, o.now, o.theme.accent);
    if (o.selected !== null && o.selected !== undefined) drawSelection(ctx, view, o.selected, rect, measure, o.theme.accent);
  }
}
