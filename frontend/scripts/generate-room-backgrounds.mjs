#!/usr/bin/env node
/**
 * Generates the six room background presets (`public/images/room-background/<name>.webp`, 1920x1080).
 *
 * The pictures are original work for Aedes, drawn here from the brand palette (public/tokens.css): quiet mineral surfaces with an architectural
 * line (a grid, columns, strata, arches, travertine bands). No photograph, no third-party asset. They are decoration under a dimming layer, so
 * they stay low in contrast on purpose.
 *
 * Needs the `cwebp` command (libwebp) on the PATH. Not part of the build: run it by hand when a preset is changed, and commit the result.
 *   node frontend/scripts/generate-room-backgrounds.mjs
 */
// @ts-nocheck -- standalone generator script run by hand with node, not part of the typed build
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const W = 1920;
const H = 1080;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'images', 'room-background');

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v) => Math.min(1, Math.max(0, v));
/** Deterministic noise in [-1, 1] (no Math.random: the files are reproducible). */
const noise = (x, y) => {
  let n = (x * 374761393 + y * 668265263) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return (((n ^ (n >>> 16)) >>> 0) / 4294967295) * 2 - 1;
};
const lineAt = (v, step, width) => (Math.min(v % step, step - (v % step)) < width ? 1 : 0);

const diagonal = (x, y) => clamp01((x / W + y / H) / 2);

/** One painter per preset: (x, y) -> [r, g, b]. */
const PRESETS = {
  // slate canvas with the architectural grid of the brand
  ardesia: (x, y) => {
    let c = mix(hex('#121417'), hex('#1c2026'), diagonal(x, y));
    if (lineAt(x, 96, 1) || lineAt(y, 96, 1)) c = mix(c, hex('#f2efe9'), 0.045);
    return c;
  },
  // basalt: tall columns, each lit from one side
  basalto: (x, y) => {
    const col = x % 240;
    let c = mix(hex('#14181d'), hex('#242931'), clamp01(col / 240) * 0.8 + y / H * 0.2);
    if (col < 2) c = mix(c, hex('#f2efe9'), 0.07);
    return c;
  },
  // lava stone: warm and dark, a soft glow low in the picture and fine strata
  lava: (x, y) => {
    const d = Math.hypot((x - W * 0.7) / W, (y - H * 1.05) / H);
    let c = mix(hex('#2d251f'), hex('#181411'), clamp01(d * 1.6));
    if (lineAt(y + Math.floor(Math.sin(x / 260) * 14), 54, 1)) c = mix(c, hex('#f2efe9'), 0.03);
    return c;
  },
  // limestone: a light, quiet surface (made for the light theme) with a fine grid
  calce: (x, y) => {
    let c = mix(hex('#d9d4c9'), hex('#bdb8ac'), diagonal(x, y));
    if (lineAt(x, 128, 1) || lineAt(y, 128, 1)) c = mix(c, hex('#121417'), 0.07);
    return c;
  },
  // obsidian green: deep, with arches that repeat across the width
  ossidiana: (x, y) => {
    const pitch = 360;
    const cx = ((x % pitch) + pitch) % pitch - pitch / 2;
    const base = mix(hex('#0c1613'), hex('#173129'), clamp01(1 - y / H) * 0.8 + 0.1);
    // arch: a half circle on a column
    const r = Math.hypot(cx, y - H * 0.55);
    const onArch = (y < H * 0.55 && Math.abs(r - 130) < 1.2) || (y >= H * 0.55 && Math.abs(Math.abs(cx) - 130) < 1.2 && y < H * 0.95);
    return onArch ? mix(base, hex('#389882'), 0.22) : base;
  },
  // travertine: warm bands with the pitted line of the stone
  travertino: (x, y) => {
    const band = Math.floor(y / 72);
    const shade = ((band * 37) % 11) / 11;
    let c = mix(hex('#f2efe9'), hex('#dcd7cc'), 0.25 + shade * 0.5);
    if (lineAt(y, 72, 1)) c = mix(c, hex('#524f49'), 0.14);
    if (Math.abs(noise(Math.floor(x / 9), band)) > 0.93 && y % 72 > 28 && y % 72 < 38) c = mix(c, hex('#524f49'), 0.1);
    return c;
  },
};

/** PNG (8 bit RGB, no filter) of a painter. */
function png(paint) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    const row = y * (W * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const [r, g, b] = paint(x, y);
      const n = noise(x, y) * 1.2; // dither: no visible banding in the gradients
      raw[row + 1 + x * 3] = Math.round(Math.min(255, Math.max(0, r + n)));
      raw[row + 2 + x * 3] = Math.round(Math.min(255, Math.max(0, g + n)));
      raw[row + 3 + x * 3] = Math.round(Math.min(255, Math.max(0, b + n)));
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

mkdirSync(OUT, { recursive: true });
const tmp = mkdtempSync(path.join(tmpdir(), 'aedes-bg-'));
try {
  for (const [name, paint] of Object.entries(PRESETS)) {
    const source = path.join(tmp, `${name}.png`);
    writeFileSync(source, png(paint));
    const target = path.join(OUT, `${name}.webp`);
    execFileSync('cwebp', ['-quiet', '-q', '72', '-m', '6', '-sharp_yuv', source, '-o', target]);
    process.stdout.write(`${name}.webp ${String(Math.round(statSync(target).size / 1024))} KB\n`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
