// @ts-check
/**
 * Generates the notification sounds of `public/sounds/` from pure maths: sine tones with two soft harmonics, a 6 ms
 * attack and an exponential decay, 16-bit mono PCM at 22.05 kHz, peak -6 dBFS. No samples, no third-party material,
 * no randomness: the output is byte-identical on every run (a unit test compares the files with this output).
 *
 *   node scripts/gen-sounds.mjs          # rewrites frontend/public/sounds/*.wav
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SAMPLE_RATE = 22050;
const PEAK = 0.5;

/** @typedef {{ freq: number, start: number, duration: number, gain?: number }} Note  (seconds, Hz) */

/** @type {Record<string, { length: number, notes: Note[] }>} */
export const SOUND_DEFINITIONS = {
  // someone enters: E5 then B5, rising
  join: { length: 0.5, notes: [{ freq: 659.25, start: 0, duration: 0.22 }, { freq: 987.77, start: 0.1, duration: 0.38 }] },
  // someone leaves: B5 then E5, falling, a little softer
  leave: { length: 0.5, notes: [{ freq: 987.77, start: 0, duration: 0.22, gain: 0.8 }, { freq: 659.25, start: 0.1, duration: 0.38, gain: 0.8 }] },
  // chat message: one soft A5
  message: { length: 0.4, notes: [{ freq: 880, start: 0, duration: 0.4 }] },
  // short tick (raised hand, small events)
  blip: { length: 0.12, notes: [{ freq: 1046.5, start: 0, duration: 0.12, gain: 0.9 }] },
  // emoji reaction: C6 E6 G6 arpeggio
  emoji: { length: 0.42, notes: [{ freq: 1046.5, start: 0, duration: 0.18 }, { freq: 1318.51, start: 0.06, duration: 0.18 }, { freq: 1567.98, start: 0.12, duration: 0.3 }] },
};

const ATTACK = 0.006;
const RELEASE = 0.02;

/** @param {string} name @returns {Float64Array} samples in [-1, 1] */
function synthesize(name) {
  const def = SOUND_DEFINITIONS[name];
  if (def === undefined) throw new Error(`gen-sounds: unknown sound "${name}"`);
  const out = new Float64Array(Math.round(def.length * SAMPLE_RATE));
  for (const note of def.notes) {
    const first = Math.round(note.start * SAMPLE_RATE);
    const count = Math.round(note.duration * SAMPLE_RATE);
    const tau = note.duration / 4;
    for (let i = 0; i < count && first + i < out.length; i += 1) {
      const t = i / SAMPLE_RATE;
      const phase = 2 * Math.PI * note.freq * t;
      const tone = Math.sin(phase) + 0.25 * Math.sin(2 * phase) + 0.08 * Math.sin(3 * phase);
      const attack = Math.min(1, t / ATTACK);
      const release = Math.min(1, (note.duration - t) / RELEASE);
      const sample = tone * attack * Math.max(0, release) * Math.exp(-t / tau) * (note.gain ?? 1);
      out[first + i] = (out[first + i] ?? 0) + sample;
    }
  }
  let max = 0;
  for (const s of out) max = Math.max(max, Math.abs(s));
  const scale = max > 0 ? PEAK / max : 0;
  return out.map((s) => s * scale);
}

/** @param {string} name @returns {Buffer} a complete RIFF/WAVE file */
export function renderWav(name) {
  const samples = synthesize(name);
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), i * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** @returns {Record<string, Buffer>} file name -> bytes */
export function renderAll() {
  return Object.fromEntries(Object.keys(SOUND_DEFINITIONS).map((name) => [`${name}.wav`, renderWav(name)]));
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/sounds');
  await mkdir(dir, { recursive: true });
  for (const [file, bytes] of Object.entries(renderAll())) {
    await writeFile(path.join(dir, file), bytes);
    console.log(`gen-sounds: ${file} (${bytes.length} bytes)`);
  }
}
