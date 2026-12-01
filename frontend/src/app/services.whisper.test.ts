// P5-T15: the Whisper captions source in the room runtime (the mic track on the air, the socket request, the lifetime), over the real
// signaling client and local media, with fakes at the edges (server, getUserMedia, MediaRecorder).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecorderCtorLike } from '../core/speech/whisper';
import { clavisService, getCaptions } from './services';
import { bootRig, settle, type Rig } from './roomTesting';
import { collabStore } from '../store/collabStore';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { resetRoomScopedStores } from '../store/bindings';
import { roomStore } from '../store/roomStore';

class Recorder {
  static all: Recorder[] = [];
  static isTypeSupported = (type: string): boolean => type === 'audio/webm;codecs=opus';
  state = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(readonly stream: { tracks: unknown[] }) {
    Recorder.all.push(this);
  }
  start(): void {
    this.state = 'recording';
  }
  stop(): void {
    if (this.state === 'inactive') throw new Error('InvalidStateError');
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(4_096)]) });
    this.onstop?.({});
  }
}

let rig: Rig | null = null;
let streams: { tracks: unknown[] }[] = [];

function boot(whisperEnabled = true): Rig {
  streams = [];
  const r = bootRig([], {
    whisper: {
      recorder: Recorder as unknown as RecorderCtorLike,
      audioContext: null,
      createStream: (tracks) => {
        const s = { tracks };
        streams.push(s);
        return s as unknown as MediaStream;
      },
    },
  });
  r.mock.welcomeOver = {
    features: { ...(r.mock.welcomeOver['features'] as object), captions: { webSpeech: true, whisper: { enabled: whisperEnabled, segmentSeconds: 2 } } },
  };
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'transcribe.request') {
      r.mock.ack(socket, frame.id, true, { text: ' ciao a tutti ', language: 'it' });
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  return (rig = r);
}

beforeEach(() => {
  vi.useFakeTimers();
  Recorder.all = [];
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  vi.useRealTimers();
});

async function joinWithMic(r: Rig): Promise<void> {
  await r.runtime.prejoinMedia.startMic();
  await settle();
  await r.join();
  await settle();
}

describe('Whisper captions in the room runtime', () => {
  it('is offered only when the welcome says so (a welcome that switches it off, or a missing block, is "not offered")', async () => {
    const off = boot(false);
    await joinWithMic(off);
    expect(roomStore.getState().serverInfo?.features.captions.whisper.enabled).toBe(false);
    expect(getCaptions().engines()).toEqual({ webspeech: false, whisper: false }); // (no SpeechRecognition in the test browser)
    expect(getCaptions().startLocal('it-IT', { engine: 'whisper', micOffConfirmed: true })).toEqual({ ok: false, code: 'engine_unavailable' });
  });

  it('records the mic track that is on the air, sends each segment as transcribe.request and shows the text as the user\'s own caption', async () => {
    const r = boot();
    await joinWithMic(r);
    expect(getCaptions().engines().whisper).toBe(true);
    expect(getCaptions().startLocal('it-IT', { engine: 'whisper' })).toEqual({ ok: true });
    expect(collabStore.getState().captions.capture).toBe('listening');
    expect(Recorder.all).toHaveLength(1);
    // the recorder works on a stream made of the published mic track: the call's own track, no second capture
    expect(streams).toHaveLength(1);
    expect(streams[0]?.tracks).toHaveLength(1);
    await settle(2_000);
    const frames = r.frames('transcribe.request');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload).toMatchObject({ mimeType: 'audio/webm', language: 'it-IT', durationMs: 2_000 });
    expect(typeof frames[0]?.payload['audio']).toBe('string');
    expect(collabStore.getState().captions.lines.map((l) => [l.text, l.final])).toEqual([['ciao a tutti', true]]);
  });

  it('muting the microphone stops the recorder and sends what was said before (nothing is transcribed while muted); unmuting records again', async () => {
    const r = boot();
    await joinWithMic(r);
    getCaptions().startLocal('it-IT', { engine: 'whisper' });
    const first = Recorder.all[0];
    await settle(500);
    await (await import('./services')).services.media.setMicEnabled(false);
    await settle();
    expect(collabStore.getState().captions.capture).toBe('paused');
    expect(first?.state).toBe('inactive');
    await settle(10_000);
    // the stretch before the mute was flushed (500 ms of speech); nothing else while muted
    expect(r.frames('transcribe.request')).toHaveLength(1);
    expect(collabStore.getState().captions.lines.map((l) => l.text)).toEqual(['ciao a tutti']);
    await (await import('./services')).services.media.setMicEnabled(true);
    await settle();
    expect(collabStore.getState().captions.capture).toBe('listening');
    await settle(2_000);
    expect(r.frames('transcribe.request')).toHaveLength(2);
  });

  it('leaving the room stops the recorder, the timers and the request path, and the facade is inert again', async () => {
    const r = boot();
    await joinWithMic(r);
    getCaptions().startLocal('it-IT', { engine: 'whisper' });
    await settle(500);
    await r.runtime.dispose();
    expect(Recorder.all.every((rec) => rec.state === 'inactive')).toBe(true);
    const before = r.frames('transcribe.request').length;
    await settle(10_000);
    expect(r.frames('transcribe.request')).toHaveLength(before);
    expect(getCaptions().active).toBe(false);
  });

  it('a server that refuses transcription (transcribe.disabled) ends the capture with an error state, once', async () => {
    const r = boot();
    await joinWithMic(r);
    const base = r.mock.onFrame;
    r.mock.onFrame = (socket, frame) => {
      if (frame.type === 'transcribe.request') {
        r.mock.ack(socket, frame.id, false, undefined, 'transcribe.disabled');
        return true;
      }
      return base?.(socket, frame) ?? false;
    };
    getCaptions().startLocal('it-IT', { engine: 'whisper' });
    await settle(2_000);
    expect(collabStore.getState().captions.capture).toBe('unavailable');
    await settle(10_000);
    expect(r.frames('transcribe.request')).toHaveLength(1);
  });
});
