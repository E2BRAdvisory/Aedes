/**
 * Landing page effects, as a chunk of their own (the page loads it only when the policy allows one of them): a spotlight behind the heading,
 * a soft light that follows the pointer and seasonal snow. All of it is `aria-hidden`, `pointer-events: none` and painted behind the content;
 * colours are theme tokens. Every listener, frame request and timer is released on unmount.
 */
import { useEffect, useRef } from 'react';

import './landingEffects.css';

export interface LandingEffectsProps {
  spotlight: boolean;
  cursorLight: boolean;
  snow: boolean;
}

export function LandingEffects({ spotlight, cursorLight, snow }: LandingEffectsProps) {
  return (
    <div className="ae-fx" aria-hidden="true" data-testid="landing-effects">
      {spotlight ? <div className="ae-fx__spotlight" /> : null}
      {cursorLight ? <CursorLight /> : null}
      {snow ? <Snow /> : null}
    </div>
  );
}

/** A radial light centred on the pointer. Position is written to custom properties once per frame. */
function CursorLight() {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    let x = 0;
    let y = 0;
    const paint = () => {
      frame = 0;
      el.current?.style.setProperty('--ae-fx-x', `${x}px`);
      el.current?.style.setProperty('--ae-fx-y', `${y}px`);
      el.current?.setAttribute('data-active', 'true');
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      x = event.clientX;
      y = event.clientY;
      if (frame === 0) frame = requestAnimationFrame(paint);
    };
    const onLeave = () => {
      el.current?.removeAttribute('data-active');
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, []);
  return <div ref={el} className="ae-fx__cursor" />;
}

interface Flake {
  x: number;
  y: number;
  r: number;
  vy: number;
  drift: number;
  phase: number;
}

const SNOW_MAX = 80;
/** Quiet time after the last `resize` event before the flakes are re-seeded and the canvas resized. */
export const RESIZE_DEBOUNCE_MS = 150;

/** Number of flakes for a viewport: sparse, never more than `SNOW_MAX`. */
export function flakeCount(width: number, height: number): number {
  return Math.max(24, Math.min(SNOW_MAX, Math.round((width * height) / 22000)));
}

function Snow() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d') ?? null;
    if (el === null || ctx === null) return;
    let w = 0;
    let h = 0;
    let flakes: Flake[] = [];
    let frame = 0;
    let last = 0;
    let colour = '';
    let tick = 0;
    const seed = (): Flake => ({ x: Math.random() * w, y: Math.random() * h, r: 1 + Math.random() * 2.2, vy: 18 + Math.random() * 32, drift: 8 + Math.random() * 14, phase: Math.random() * Math.PI * 2 });
    const resize = () => {
      w = window.innerWidth;
      h = window.innerHeight;
      el.width = w;
      el.height = h;
      const n = flakeCount(w, h);
      flakes = Array.from({ length: n }, seed);
      colour = getComputedStyle(el).color;
    };
    const step = (now: number) => {
      frame = requestAnimationFrame(step);
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (++tick % 180 === 0) colour = getComputedStyle(el).color; // a theme change shows up within a few seconds
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = colour;
      ctx.globalAlpha = 0.55;
      for (const f of flakes) {
        f.y += f.vy * dt;
        f.phase += dt;
        f.x += Math.sin(f.phase) * f.drift * dt;
        if (f.y > h + 4) {
          f.y = -4;
          f.x = Math.random() * w;
        }
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    const start = () => {
      if (frame === 0) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    };
    const stop = () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    // a window being dragged fires resize continuously: re-seed once it has settled
    let settle = 0;
    const onResize = () => {
      window.clearTimeout(settle);
      settle = window.setTimeout(resize, RESIZE_DEBOUNCE_MS);
    };
    resize();
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) start();
    return () => {
      stop();
      window.clearTimeout(settle);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return <canvas ref={canvas} className="ae-fx__snow" />;
}
