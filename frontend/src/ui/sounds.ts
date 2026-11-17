/**
 * Notification sounds (`public/sounds/<name>.wav`, synthesized by scripts/gen-sounds.mjs). Browsers refuse audio
 * before a user gesture: `unlock()` arms a one-time gesture listener that primes every element; until then `play()`
 * simply resolves `false`. Playing never throws.
 */
export const SOUND_NAMES = ['join', 'leave', 'message', 'blip', 'emoji'] as const;
export type SoundName = (typeof SOUND_NAMES)[number];

export function soundUrl(name: SoundName): string {
  return `/sounds/${name}.wav`;
}

/** The part of `HTMLAudioElement` the player uses (injectable in tests). */
export interface AudioLike {
  volume: number;
  muted: boolean;
  currentTime: number;
  preload: string;
  play(): Promise<void>;
  pause(): void;
}

export interface SoundPlayerOptions {
  createAudio?: (url: string) => AudioLike;
  /** Same sound within this window is dropped (a burst of messages is one ping). Default 150 ms. */
  minIntervalMs?: number;
  now?: () => number;
  /** Where the gesture listeners go. Default `document`. */
  eventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
}

export interface SoundPlayer {
  /** Resolves `true` when playback started, `false` when disabled, throttled, blocked by the browser or failed. */
  play(name: SoundName): Promise<boolean>;
  /** Arms the one-time user-gesture priming (idempotent). */
  unlock(): void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** 0..1, applied to the next playback. */
  setVolume(volume: number): void;
  /** Removes pending gesture listeners and drops the audio elements. */
  dispose(): void;
}

const GESTURES = ['pointerdown', 'keydown', 'touchend'] as const;

export function createSoundPlayer(options: SoundPlayerOptions = {}): SoundPlayer {
  const createAudio = options.createAudio ?? ((url: string) => new Audio(url));
  const minInterval = options.minIntervalMs ?? 150;
  const now = options.now ?? (() => Date.now());
  const audios = new Map<SoundName, AudioLike>();
  const lastPlayed = new Map<SoundName, number>();
  let enabled = true;
  let volume = 1;
  let armed: (() => void) | null = null;

  const audioFor = (name: SoundName): AudioLike => {
    let audio = audios.get(name);
    if (audio === undefined) {
      audio = createAudio(soundUrl(name));
      audio.preload = 'auto';
      audios.set(name, audio);
    }
    return audio;
  };

  const prime = async () => {
    await Promise.all(
      SOUND_NAMES.map(async (name) => {
        try {
          const audio = audioFor(name);
          try {
            audio.muted = true;
            await audio.play();
            audio.pause();
            audio.currentTime = 0;
          } finally {
            audio.muted = false;
          }
        } catch {
          // still blocked or unsupported: play() will report false
        }
      }),
    );
  };

  return {
    async play(name) {
      if (!enabled) return false;
      const at = now();
      const previous = lastPlayed.get(name);
      if (previous !== undefined && at - previous < minInterval) return false;
      lastPlayed.set(name, at);
      try {
        const audio = audioFor(name);
        audio.volume = volume;
        audio.currentTime = 0;
        await audio.play();
        return true;
      } catch {
        return false;
      }
    },
    unlock() {
      if (armed !== null || (typeof document === 'undefined' && options.eventTarget === undefined)) return;
      const target = options.eventTarget ?? document;
      const release = () => {
        for (const gesture of GESTURES) target.removeEventListener(gesture, onGesture, true);
        armed = null;
      };
      const onGesture = () => {
        release();
        void prime();
      };
      for (const gesture of GESTURES) target.addEventListener(gesture, onGesture, true);
      armed = release;
    },
    setEnabled(next) {
      enabled = next;
    },
    isEnabled: () => enabled,
    setVolume(next) {
      volume = Math.min(1, Math.max(0, next));
    },
    dispose() {
      armed?.();
      for (const audio of audios.values()) audio.pause();
      audios.clear();
      lastPlayed.clear();
    },
  };
}

/** Application-wide player (sounds on, full volume; the settings store switches it). */
export const sounds: SoundPlayer = createSoundPlayer();

export function playSound(name: SoundName): Promise<boolean> {
  return sounds.play(name);
}

export function unlockSounds(): void {
  sounds.unlock();
}
