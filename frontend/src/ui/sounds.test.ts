// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { renderAll, SAMPLE_RATE } from '../../scripts/gen-sounds.mjs';
import { createSoundPlayer, SOUND_NAMES, soundUrl, type AudioLike } from './sounds';

function fakeAudio(overrides: Partial<AudioLike> = {}): AudioLike & { played: number } {
  const audio = {
    volume: 1,
    muted: false,
    currentTime: 5,
    preload: '',
    played: 0,
    play: vi.fn(() => {
      audio.played += 1;
      return Promise.resolve();
    }),
    pause: vi.fn(),
    ...overrides,
  };
  return audio;
}

describe('sound player', () => {
  it('plays a sound from the start with the configured volume', async () => {
    const created: string[] = [];
    const audio = fakeAudio();
    const player = createSoundPlayer({
      createAudio: (url) => {
        created.push(url);
        return audio;
      },
    });
    player.setVolume(0.4);
    expect(await player.play('message')).toBe(true);
    expect(created).toEqual(['/sounds/message.wav']);
    expect(audio.volume).toBe(0.4);
    expect(audio.currentTime).toBe(0);
    expect(audio.preload).toBe('auto');
  });

  it('reuses the element of a sound and clamps the volume to 0..1', async () => {
    const createAudio = vi.fn(() => fakeAudio());
    const player = createSoundPlayer({ createAudio, minIntervalMs: 0 });
    player.setVolume(7);
    await player.play('join');
    await player.play('join');
    expect(createAudio).toHaveBeenCalledTimes(1);
    const audio = createAudio.mock.results[0]?.value as AudioLike;
    expect(audio.volume).toBe(1);
    player.setVolume(-3);
    await player.play('join');
    expect(audio.volume).toBe(0);
  });

  it('does nothing while disabled, and resumes when re-enabled', async () => {
    const createAudio = vi.fn(() => fakeAudio());
    const player = createSoundPlayer({ createAudio });
    player.setEnabled(false);
    expect(player.isEnabled()).toBe(false);
    expect(await player.play('join')).toBe(false);
    expect(createAudio).not.toHaveBeenCalled();
    player.setEnabled(true);
    expect(await player.play('join')).toBe(true);
  });

  it('drops the same sound inside the minimum interval (a burst of messages is one ping)', async () => {
    let clock = 1000;
    const player = createSoundPlayer({ createAudio: () => fakeAudio(), now: () => clock, minIntervalMs: 150 });
    expect(await player.play('message')).toBe(true);
    clock += 100;
    expect(await player.play('message')).toBe(false);
    expect(await player.play('join')).toBe(true); // another sound is not throttled
    clock += 100;
    expect(await player.play('message')).toBe(true);
  });

  it('reports false instead of throwing when the browser blocks playback (no user gesture yet)', async () => {
    const blocked = fakeAudio({ play: () => Promise.reject(new DOMException('blocked', 'NotAllowedError')) });
    const player = createSoundPlayer({ createAudio: () => blocked });
    await expect(player.play('join')).resolves.toBe(false);
  });

  it('reports false when the audio element cannot be created at all (no Audio support)', async () => {
    const player = createSoundPlayer({
      createAudio: () => {
        throw new Error('no audio here');
      },
    });
    await expect(player.play('blip')).resolves.toBe(false);
  });

  describe('unlock', () => {
    function fakeTarget() {
      const handlers = new Map<string, Set<() => void>>();
      return {
        handlers,
        addEventListener: (type: string, handler: () => void) => {
          const set = handlers.get(type) ?? new Set();
          set.add(handler);
          handlers.set(type, set);
        },
        removeEventListener: (type: string, handler: () => void) => handlers.get(type)?.delete(handler),
        fire(type: string) {
          for (const handler of [...(handlers.get(type) ?? [])]) handler();
        },
        count: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
      };
    }

    it('arms the gesture listeners once, primes every sound on the first gesture (muted) and then disarms', async () => {
      const target = fakeTarget();
      const audios: ReturnType<typeof fakeAudio>[] = [];
      const player = createSoundPlayer({
        eventTarget: target as unknown as EventTarget,
        createAudio: () => {
          const audio = fakeAudio();
          audios.push(audio);
          return audio;
        },
      });
      player.unlock();
      player.unlock();
      expect(target.count()).toBe(3);
      target.fire('pointerdown');
      expect(target.count()).toBe(0);
      await vi.waitFor(() => {
        expect(audios).toHaveLength(SOUND_NAMES.length);
        expect(audios.every((audio) => audio.played === 1)).toBe(true);
      });
      expect(audios.every((audio) => !audio.muted && audio.currentTime === 0)).toBe(true);
    });

    it('dispose removes pending listeners and pauses what exists', async () => {
      const target = fakeTarget();
      const pause = vi.fn();
      const audio = fakeAudio({ pause });
      const player = createSoundPlayer({ eventTarget: target as unknown as EventTarget, createAudio: () => audio });
      player.unlock();
      await player.play('join');
      player.dispose();
      expect(target.count()).toBe(0);
      expect(pause).toHaveBeenCalled();
    });
  });

  it('maps each name to a file under /sounds/', () => {
    expect(SOUND_NAMES.map(soundUrl)).toEqual(['/sounds/join.wav', '/sounds/leave.wav', '/sounds/message.wav', '/sounds/blip.wav', '/sounds/emoji.wav']);
  });
});

describe('public/sounds', () => {
  const dir = fileURLToPath(new URL('../../public/sounds/', import.meta.url));
  const generated = renderAll();

  it('has exactly one file per sound name, valid mono 16-bit PCM WAV, short and not clipping', () => {
    expect(Object.keys(generated).sort()).toEqual(SOUND_NAMES.map((name) => `${name}.wav`).sort());
    for (const name of SOUND_NAMES) {
      const bytes = readFileSync(`${dir}${name}.wav`);
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
      expect(bytes.readUInt16LE(20), 'PCM').toBe(1);
      expect(bytes.readUInt16LE(22), 'mono').toBe(1);
      expect(bytes.readUInt32LE(24)).toBe(SAMPLE_RATE);
      expect(bytes.readUInt16LE(34), 'bits').toBe(16);
      const samples = (bytes.length - 44) / 2;
      expect(bytes.readUInt32LE(40)).toBe(samples * 2);
      expect(samples / SAMPLE_RATE, `${name} duration`).toBeLessThan(1);
      let peak = 0;
      for (let i = 0; i < samples; i += 1) peak = Math.max(peak, Math.abs(bytes.readInt16LE(44 + i * 2)));
      expect(peak, `${name} peak`).toBeLessThanOrEqual(Math.round(0.5 * 32767) + 1);
      expect(peak, `${name} audible`).toBeGreaterThan(5000);
    }
  });

  it('is what scripts/gen-sounds.mjs produces (within 2 LSB: libm may differ in the last bit)', () => {
    for (const [file, expected] of Object.entries(generated)) {
      const actual = readFileSync(`${dir}${file}`);
      expect(actual.length, file).toBe(expected.length);
      expect(actual.subarray(0, 44).equals(expected.subarray(0, 44)), `${file} header`).toBe(true);
      for (let i = 44; i < actual.length; i += 2) {
        expect(Math.abs(actual.readInt16LE(i) - expected.readInt16LE(i)), `${file}[${i}]`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('generates identical bytes on every run', () => {
    const again = renderAll();
    for (const [file, bytes] of Object.entries(generated)) expect(bytes.equals(again[file] ?? Buffer.alloc(0)), file).toBe(true);
  });
});
