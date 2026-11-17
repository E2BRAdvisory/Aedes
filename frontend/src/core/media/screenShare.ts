/**
 * `getDisplayMedia` wrapper: needs transient activation (the caller invokes it from a gesture), sets
 * `contentHint = 'detail'` on the video track, accepts the optional tab/system audio track, and reports the end
 * of the share by the browser ("Stop sharing" bar) through `onEnded`. A `stop()` during a pending picker discards
 * the stream that arrives later (and stops its tracks): no orphan track after concurrent operations.
 */
import { buildDisplayConstraints, type ScreenOptions } from './constraints';
import { classifyMediaError } from './devices';
import type { AcquireResult, MediaDevicesLike, UserActivationLike } from './types';

export interface ScreenCapture {
  stream: MediaStream;
  video: MediaStreamTrack;
  /** Tab/system audio, when granted. */
  audio: MediaStreamTrack | null;
}

export interface ScreenShareOptions {
  mediaDevices: MediaDevicesLike;
  userActivation?: UserActivationLike | undefined;
  /** The browser (or the device) ended the capture; the share has already been stopped here. */
  onEnded(which: 'video' | 'audio'): void;
}

export class ScreenShare {
  private current: (ScreenCapture & { cleanup: () => void }) | null = null;
  private seq = 0;

  constructor(private readonly opts: ScreenShareOptions) {}

  get capture(): ScreenCapture | null {
    return this.current;
  }

  async start(options: ScreenOptions): Promise<AcquireResult<ScreenCapture>> {
    const { mediaDevices, userActivation } = this.opts;
    if (mediaDevices.getDisplayMedia === undefined) return { ok: false, code: 'unsupported' };
    if (userActivation !== undefined && !userActivation.isActive) return { ok: false, code: 'activation' };
    const seq = ++this.seq;
    let stream: MediaStream;
    try {
      stream = await mediaDevices.getDisplayMedia(buildDisplayConstraints(options));
    } catch (e) {
      return { ok: false, code: seq === this.seq ? classifyMediaError(e).code : 'superseded' };
    }
    const video = stream.getVideoTracks()[0];
    if (seq !== this.seq || video === undefined) {
      for (const t of stream.getTracks()) t.stop();
      return { ok: false, code: seq !== this.seq ? 'superseded' : 'unknown' };
    }
    video.contentHint = 'detail';
    const audio = stream.getAudioTracks()[0] ?? null;
    const onVideoEnded = (): void => {
      this.stop(false);
      this.opts.onEnded('video');
    };
    const onAudioEnded = (): void => {
      this.opts.onEnded('audio');
    };
    video.addEventListener('ended', onVideoEnded);
    audio?.addEventListener('ended', onAudioEnded);
    const capture = {
      stream,
      video,
      audio,
      cleanup: (): void => {
        video.removeEventListener('ended', onVideoEnded);
        audio?.removeEventListener('ended', onAudioEnded);
      },
    };
    // The new capture is in place before the previous one is released (acquire before stopping the old).
    const prev = this.current;
    this.current = capture;
    if (prev !== null) {
      prev.cleanup();
      for (const t of prev.stream.getTracks()) t.stop();
    }
    return { ok: true, value: capture };
  }

  /** Stop the share and every track. `cancelPending` also invalidates a picker still open. Idempotent. */
  stop(cancelPending = true): void {
    if (cancelPending) this.seq++;
    const c = this.current;
    if (c === null) return;
    this.current = null;
    c.cleanup();
    for (const t of c.stream.getTracks()) t.stop();
  }
}
