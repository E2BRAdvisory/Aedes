/**
 * Local recording engine (01 section 5.10, P5-T18). The recording never leaves the browser: `MediaRecorder` writes 1 s
 * chunks to a sink (File System Access streaming or a blob download, see `sinks.ts`).
 *
 * Sources
 *  - `camera`: the camera track that goes out to the peers (the processed one when a virtual background is on, so the
 *    real background is never recorded) plus the mixed audio;
 *  - `screen`: a NEW `getDisplayMedia` capture (independent of the screen share) plus the mixed audio; desktop only,
 *    mobile is forced to `camera`.
 *  - the audio is always a mix (`AudioMixer`): the local microphone as published (noise suppression and mute apply),
 *    the audio of the capture, and every remote participant. A participant that joins later is mixed in on `peer.stream`,
 *    one that leaves is removed on `peer.stream(null)` / `room.peer.left`; the destination track never changes, so the
 *    recording is not interrupted.
 *
 * Lifecycle: `idle -> recording <-> paused -> stopping -> idle`. The recording ends (and the file is saved) on `stop()`,
 * when the recorded video track ends or is replaced (the camera was turned off or changed, the browser's "stop sharing"
 * bar), on a write error (disk full), on `room.exit` and on `dispose()`. `stop()` resolves only once the file is saved,
 * which is what leaving the room waits for. Tracks created for the recording (the capture) are stopped and the mixer is
 * closed in every path; the camera and microphone tracks belong to `LocalMedia` and are never stopped here.
 *
 * Every failure is reported as a `media.notice` (`notice.recording.*`, localised by the UI) and the state returns to
 * `idle`; nothing throws to the caller. `peer.status{rec}` and the presenter notice are the `announce` port's business.
 */
import type { EventBus, RecordingState } from '../../events/EventBus';
import { buildDisplayConstraints } from '../constraints';
import { classifyMediaError } from '../devices';
import type { MediaDevicesLike, PlatformInfo, UserActivationLike } from '../types';
import { pickRecordingMime, recordingFileName } from './mime';
import { isQuotaError, type RecordingSink, type SaveMode, type SaveResult, type SinkRequest } from './sinks';

/**
 * 1 s timeslice: chunks reach the sink every second. That bounds what a crash loses only for the download sink's memory
 * use, not for the file: with File System Access Chromium writes to a temporary swap file and commits it at `close()`,
 * so a crash or a killed tab before the stop loses the whole recording, not the last second.
 */
export const RECORDING_TIMESLICE_MS = 1000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;

export type RecordingSource = 'camera' | 'screen';

/** Why `start()` did not start. `cancelled` = the user closed a picker (no notice), `busy` = already recording (no notice). */
export type RecordingStartFailure = 'unsupported' | 'no-source' | 'source-changed' | 'activation' | 'screen-denied' | 'screen-failed' | 'recorder' | 'busy' | 'cancelled';

export type RecordingStopReason = 'user' | 'source-ended' | 'source-changed' | 'quota' | 'write' | 'recorder' | 'room-exit' | 'dispose';

export type StartOutcome = { ok: true; source: RecordingSource; mime: string; mode: SaveMode } | { ok: false; code: RecordingStartFailure };

export interface RecordingOutcome {
  /** What was saved; `null` when nothing could be saved. */
  saved: SaveResult | null;
  reason: RecordingStopReason;
  /** Set when the recording stopped or could not be saved because of a storage problem. */
  error: 'quota' | 'write' | 'save' | null;
}

export interface RecordingSnapshot {
  state: RecordingState;
  source: RecordingSource | null;
  /** Where the file goes; known from the start of the recording. */
  mode: SaveMode | null;
  mime: string | null;
}

/** The slice of `MediaRecorder` the engine uses. Handlers are plain properties: one owner, nothing to unregister. */
export interface MediaRecorderLike {
  readonly state: 'inactive' | 'recording' | 'paused';
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
  pause(): void;
  resume(): void;
}

/** The slice of `AudioMixer` the engine uses. */
export interface RecordingMixer {
  readonly stream: MediaStream;
  add(key: string, stream: MediaStream): boolean;
  remove(key: string): void;
  dispose(): void;
}

export interface RemoteAudio {
  peerId: string;
  /** `mic` carries the voice, `screen` the screen-audio of a share. */
  role: 'mic' | 'screen';
  stream: MediaStream;
}

export interface RecorderTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RecorderOptions {
  bus: Pick<EventBus, 'emit' | 'on'>;
  platform: PlatformInfo;
  /** `false` when the browser has no `MediaRecorder`. */
  supported: boolean;
  mediaDevices: Pick<MediaDevicesLike, 'getDisplayMedia'>;
  userActivation?: UserActivationLike | undefined;
  createMediaRecorder: (stream: MediaStream, options: { mimeType?: string }) => MediaRecorderLike;
  isTypeSupported: (mime: string) => boolean;
  createMixer: () => RecordingMixer;
  createStream: (tracks: MediaStreamTrack[]) => MediaStream;
  /** Opens the file (File System Access picker or a blob download). May show a picker: call inside the user activation. */
  openSink: (request: SinkRequest) => Promise<RecordingSink | 'cancelled'>;
  /** The remote audio present when the recording starts (later ones arrive on the bus). */
  remoteAudio: () => Iterable<RemoteAudio>;
  /** Tell the room that the local user is (not) recording: `peer.status{rec}` and the presenter notice. Must not throw. */
  announce: (recording: boolean) => void;
  now?: () => number;
  timers?: RecorderTimers;
  stopTimeoutMs?: number;
}

const LOCAL_MIC = 'local:mic';
const CAPTURE_AUDIO = 'capture:audio';

interface Session {
  readonly source: RecordingSource;
  readonly mime: string;
  readonly rec: MediaRecorderLike;
  readonly sink: RecordingSink;
  readonly mixer: RecordingMixer;
  readonly video: MediaStreamTrack;
  /** Tracks created for this recording: stopped at the end. */
  readonly owned: MediaStreamTrack[];
  /** `peerId` -> mixer keys. */
  readonly remote: Map<string, Set<string>>;
  readonly startedAt: number;
  /** Time recorded before the current running segment. */
  accMs: number;
  /** Start of the running segment; `null` while paused or stopping. */
  segmentStart: number | null;
  writeChain: Promise<void>;
  writeFailed: boolean;
  /** Set synchronously when the end starts (a recorder that reports `stop` at once must not start a second end). */
  closing: boolean;
  ending: Promise<RecordingOutcome> | null;
  markStopped: () => void;
  stopped: Promise<void>;
  detach: (() => void) | null;
}

export class Recorder {
  private readonly now: () => number;
  private readonly timers: RecorderTimers;
  private session: Session | null = null;
  private starting = false;
  private startSeq = 0;
  private disposed = false;
  private readonly local: { mic: MediaStreamTrack | null; cam: MediaStreamTrack | null } = { mic: null, cam: null };
  private readonly listeners = new Set<() => void>();
  private snapshot: RecordingSnapshot = { state: 'idle', source: null, mode: null, mime: null };

  constructor(private readonly opts: RecorderOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.timers = opts.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => {
        globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
      },
    };
  }

  // ---- state ---------------------------------------------------------------------------------------------------

  get supported(): boolean {
    return this.opts.supported;
  }

  /** Stable between changes (for `useSyncExternalStore`). */
  getSnapshot(): RecordingSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Recorded time without the pauses; frozen while paused and while the file is being saved; 0 when idle. */
  elapsedMs(): number {
    const s = this.session;
    if (s === null) return 0;
    return s.accMs + (s.segmentStart === null ? 0 : Math.max(0, this.now() - s.segmentStart));
  }

  private publish(state: RecordingState, extra: { source?: RecordingSource | null; mode?: SaveMode | null; mime?: string | null } = {}): void {
    const s = this.session;
    this.snapshot = {
      state,
      source: extra.source !== undefined ? extra.source : state === 'idle' ? null : (s?.source ?? this.snapshot.source),
      mode: extra.mode !== undefined ? extra.mode : state === 'idle' ? null : (s?.sink.mode ?? this.snapshot.mode),
      mime: extra.mime !== undefined ? extra.mime : state === 'idle' ? null : (s?.mime ?? this.snapshot.mime),
    };
    for (const l of [...this.listeners]) l();
  }

  private emitState(state: RecordingState, withStart: boolean): void {
    const s = this.session;
    if (withStart && s !== null) this.opts.bus.emit('media.recording', { state, startedAt: s.startedAt, mime: s.mime });
    else this.opts.bus.emit('media.recording', { state });
  }

  private notice(level: 'info' | 'warn' | 'error', code: string, source: RecordingSource | null, message: string): void {
    this.opts.bus.emit('media.notice', { level, code: `recording.${code}`, source: source === 'screen' ? 'screen' : 'video', message });
  }

  // ---- start ---------------------------------------------------------------------------------------------------

  /**
   * Starts a recording. Call it synchronously from the click or key handler (the screen picker and the save picker need
   * the user activation). Never throws: the result says why it did not start, and the user was told through `media.notice`.
   */
  async start(requested: RecordingSource): Promise<StartOutcome> {
    if (this.disposed || this.session !== null || this.starting) return { ok: false, code: 'busy' };
    this.starting = true;
    const seq = ++this.startSeq;
    const owned: MediaStreamTrack[] = [];
    let mixer: RecordingMixer | null = null;
    let committed = false;
    const source: RecordingSource = this.opts.platform.mobile ? 'camera' : requested;
    const fail = (code: RecordingStartFailure): StartOutcome => {
      this.reportStartFailure(code, source);
      return { ok: false, code };
    };
    const superseded = (): boolean => this.disposed || seq !== this.startSeq;
    try {
      if (!this.opts.supported) return fail('unsupported');

      // 1. the video
      let video: MediaStreamTrack;
      let captureAudio: MediaStreamTrack | null = null;
      if (source === 'camera') {
        const cam = this.local.cam;
        if (cam === null || cam.readyState === 'ended') return fail('no-source');
        video = cam;
      } else {
        const devices = this.opts.mediaDevices;
        if (devices.getDisplayMedia === undefined) return fail('unsupported');
        if (this.opts.userActivation !== undefined && !this.opts.userActivation.isActive) return fail('activation');
        let capture: MediaStream;
        try {
          capture = await devices.getDisplayMedia(recordingDisplayConstraints());
        } catch (e: unknown) {
          const code = classifyMediaError(e).code;
          // `denied` is final (the user said no): never retried. A constraint the browser cannot meet (`not-found`,
          // `type`: audio capture refused, say) is relaxed once, to the video alone; a busy source is not retried
          // (there is no "next device" for a screen).
          const relax = (code === 'not-found' || code === 'type') && !superseded() && (this.opts.userActivation === undefined || this.opts.userActivation.isActive);
          if (!relax) return fail(code === 'denied' ? 'screen-denied' : 'screen-failed');
          try {
            capture = await devices.getDisplayMedia({ video: true, audio: false, selfBrowserSurface: 'exclude' } as DisplayMediaStreamOptions);
          } catch (e2: unknown) {
            return fail(classifyMediaError(e2).code === 'denied' ? 'screen-denied' : 'screen-failed');
          }
        }
        owned.push(...capture.getTracks());
        const first = capture.getVideoTracks()[0];
        if (superseded()) return { ok: false, code: 'cancelled' };
        if (first === undefined) return fail('screen-failed');
        video = first;
        captureAudio = capture.getAudioTracks()[0] ?? null;
      }

      // 2. the audio mix
      let mixed: MediaStreamTrack | undefined;
      const remote = new Map<string, Set<string>>();
      try {
        mixer = this.opts.createMixer();
        if (this.local.mic !== null && this.local.mic.readyState !== 'ended') mixer.add(LOCAL_MIC, this.opts.createStream([this.local.mic]));
        if (captureAudio !== null) mixer.add(CAPTURE_AUDIO, this.opts.createStream([captureAudio]));
        for (const r of this.opts.remoteAudio()) this.addRemote(mixer, remote, r);
        mixed = mixer.stream.getAudioTracks()[0];
      } catch {
        return fail('recorder'); // no AudioContext: a recording without the conversation is not offered
      }

      // 3. the recorder
      const stream = this.opts.createStream(mixed === undefined ? [video] : [video, mixed]);
      const wanted = pickRecordingMime(this.opts.isTypeSupported);
      let rec: MediaRecorderLike;
      try {
        rec = this.opts.createMediaRecorder(stream, wanted === null ? {} : { mimeType: wanted });
      } catch {
        return fail('unsupported');
      }
      const mime = rec.mimeType !== '' ? rec.mimeType : (wanted ?? 'video/webm');

      // 4. the file (after the capture: a refused screen picker must not leave a save dialog behind)
      let sink: RecordingSink | 'cancelled';
      try {
        sink = await this.opts.openSink({ mime, fileName: recordingFileName(new Date(this.now()), mime) });
      } catch {
        return fail('recorder');
      }
      if (sink === 'cancelled') return { ok: false, code: 'cancelled' };
      // The file dialog can stay open for a long time: what was captured before it may be out of date.
      if (superseded() || video.readyState === 'ended' || (source === 'camera' && video !== this.local.cam)) {
        await sink.abort();
        if (superseded()) return { ok: false, code: 'cancelled' };
        // a camera that was replaced (background effect, device switch) must not leave the old picture in the file
        return fail(video.readyState === 'ended' || this.local.cam === null ? 'no-source' : 'source-changed');
      }
      // the microphone may have been restarted or muted off in the meantime: the mix follows the current one
      const mic = this.local.mic;
      if (mic !== null && mic.readyState !== 'ended') mixer.add(LOCAL_MIC, this.opts.createStream([mic]));
      else mixer.remove(LOCAL_MIC);

      // 5. go
      let markStopped: () => void = () => undefined;
      const stopped = new Promise<void>((resolve) => {
        markStopped = resolve;
      });
      const startedAt = this.now();
      const session: Session = {
        source,
        mime,
        rec,
        sink,
        mixer,
        video,
        owned,
        remote,
        startedAt,
        accMs: 0,
        segmentStart: startedAt,
        writeChain: Promise.resolve(),
        writeFailed: false,
        closing: false,
        ending: null,
        markStopped,
        stopped,
        detach: null,
      };
      rec.ondataavailable = (event) => {
        this.onData(session, event.data);
      };
      rec.onstop = () => {
        session.markStopped();
        if (!session.closing) void this.end(session, 'source-ended'); // the browser stopped it (every track ended)
      };
      rec.onerror = () => {
        void this.end(session, 'recorder');
      };
      try {
        rec.start(RECORDING_TIMESLICE_MS);
      } catch {
        rec.ondataavailable = null;
        rec.onstop = null;
        rec.onerror = null;
        await sink.abort();
        return fail('recorder');
      }
      committed = true;
      this.session = session;
      this.attach(session);
      this.publish('recording');
      this.emitState('recording', true);
      this.opts.announce(true);
      return { ok: true, source, mime, mode: sink.mode };
    } finally {
      this.starting = false;
      if (!committed) {
        for (const t of owned) t.stop();
        mixer?.dispose();
      }
    }
  }

  private reportStartFailure(code: RecordingStartFailure, source: RecordingSource): void {
    switch (code) {
      case 'unsupported':
        this.notice('error', 'unsupported', source, 'This browser cannot record the meeting.');
        break;
      case 'no-source':
        this.notice('warn', 'no_source', source, 'Turn on your camera, or record the screen.');
        break;
      case 'activation':
        this.notice('warn', 'activation', source, 'Recording the screen must be started from a click or a key press.');
        break;
      case 'screen-denied':
        this.notice('warn', 'screen_denied', source, 'Screen recording was cancelled or not allowed.');
        break;
      case 'screen-failed':
        this.notice('error', 'screen_failed', source, 'The screen could not be captured.');
        break;
      case 'recorder':
        this.notice('error', 'start_failed', source, 'The recording could not be started.');
        break;
      case 'source-changed':
        this.notice('warn', 'camera_changed', source, 'The camera changed while you were choosing the file: start the recording again.');
        break;
      case 'busy':
      case 'cancelled':
        break; // the user knows: they did it, or they closed the dialog
    }
  }

  // ---- while recording -----------------------------------------------------------------------------------------

  /** Listeners that live as long as the recording: the recorded track, the room events. */
  private attach(session: Session): void {
    const onEnded = (): void => {
      void this.end(session, 'source-ended');
    };
    session.video.addEventListener('ended', onEnded);
    const { bus } = this.opts;
    const offs = [
      bus.on('peer.stream', (p) => {
        if (p.role === 'cam' || session.closing) return;
        const key = remoteKey(p.peerId, p.role);
        if (p.stream === null) {
          this.dropRemoteKey(session, p.peerId, key);
          return;
        }
        if (!this.addRemote(session.mixer, session.remote, { peerId: p.peerId, role: p.role, stream: p.stream })) {
          this.dropRemoteKey(session, p.peerId, key); // the stream has no audio (yet): do not keep a stale source
        }
      }),
      bus.on('room.peer.left', ({ payload }) => {
        const keys = session.remote.get(payload.peerId);
        if (keys === undefined) return;
        for (const key of keys) session.mixer.remove(key);
        session.remote.delete(payload.peerId);
      }),
      // a new join (resume or breakout move): the room forgot our flag, say it again
      bus.on('room.joined', () => {
        if (!session.closing) this.opts.announce(true);
      }),
      bus.on('room.exit', () => {
        void this.end(session, 'room-exit');
      }),
    ];
    session.detach = () => {
      session.video.removeEventListener('ended', onEnded);
      for (const off of offs) off();
      session.detach = null;
    };
  }

  private addRemote(mixer: RecordingMixer, remote: Map<string, Set<string>>, r: RemoteAudio): boolean {
    const key = remoteKey(r.peerId, r.role);
    const added = mixer.add(key, r.stream);
    if (added) {
      let keys = remote.get(r.peerId);
      if (keys === undefined) remote.set(r.peerId, (keys = new Set()));
      keys.add(key);
    }
    return added;
  }

  private dropRemoteKey(session: Session, peerId: string, key: string): void {
    session.mixer.remove(key);
    const keys = session.remote.get(peerId);
    keys?.delete(key);
    if (keys?.size === 0) session.remote.delete(peerId);
  }

  private onData(session: Session, chunk: Blob): void {
    if (chunk.size === 0 || session.writeFailed) return;
    // One write at a time, in order. A failed write stops the recording and keeps what is already in the file.
    session.writeChain = session.writeChain
      .then(() => session.sink.write(chunk))
      .catch((e: unknown) => {
        session.writeFailed = true;
        void this.end(session, isQuotaError(e) ? 'quota' : 'write');
      });
  }

  /** The published track of the local camera or microphone changed (wire it to `LocalMedia`'s `onTrackChange`). */
  setLocalTrack(role: 'mic' | 'cam', track: MediaStreamTrack | null): void {
    this.local[role] = track;
    const s = this.session;
    if (s === null || s.closing) return;
    if (role === 'mic') {
      // The destination track stays: the recording continues with the new microphone (or without one).
      if (track !== null && track.readyState !== 'ended') s.mixer.add(LOCAL_MIC, this.opts.createStream([track]));
      else s.mixer.remove(LOCAL_MIC);
      return;
    }
    // A MediaRecorder cannot change its video track: stop and save instead of recording a frozen or wrong picture.
    if (s.source === 'camera' && track !== s.video) void this.end(s, track === null ? 'source-ended' : 'source-changed');
  }

  pause(): boolean {
    const s = this.session;
    if (s === null || s.closing || this.snapshot.state !== 'recording') return false;
    try {
      s.rec.pause();
    } catch {
      return false;
    }
    if (s.segmentStart !== null) s.accMs += Math.max(0, this.now() - s.segmentStart);
    s.segmentStart = null;
    this.publish('paused');
    this.emitState('paused', false);
    return true;
  }

  resume(): boolean {
    const s = this.session;
    if (s === null || s.closing || this.snapshot.state !== 'paused') return false;
    try {
      s.rec.resume();
    } catch {
      return false;
    }
    s.segmentStart = this.now();
    this.publish('recording');
    this.emitState('recording', false);
    return true;
  }

  // ---- stop ----------------------------------------------------------------------------------------------------

  /**
   * Stops and saves. Resolves once the file is saved (or could not be): leaving the room waits for it. Idempotent: a
   * second call gets the same outcome. `null` when nothing was recording (a start still waiting for a picker is cancelled).
   */
  stop(): Promise<RecordingOutcome | null> {
    const s = this.session;
    if (s === null) {
      if (this.starting) this.startSeq++;
      return Promise.resolve(null);
    }
    return this.end(s, 'user');
  }

  /** Stops, waits for the save, and ignores the room from now on. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.startSeq++;
    const s = this.session;
    if (s !== null) await this.end(s, 'dispose');
    this.listeners.clear();
  }

  private end(session: Session, reason: RecordingStopReason): Promise<RecordingOutcome> {
    if (session.ending === null) {
      session.closing = true;
      session.ending = this.finish(session, reason);
    }
    return session.ending;
  }

  private async finish(session: Session, reason: RecordingStopReason): Promise<RecordingOutcome> {
    const durationMs = this.elapsedMs();
    session.accMs = durationMs; // the clock stops here, whatever the save takes
    session.segmentStart = null;
    session.detach?.();
    this.publish('stopping');
    this.emitState('stopping', false);

    const { rec } = session;
    if (rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        session.markStopped(); // already stopped
      }
    } else session.markStopped();
    // The last chunk is delivered before `stop`; a recorder that never reports it must not hold the exit forever.
    let timer: unknown = null;
    await Promise.race([
      session.stopped,
      new Promise<void>((resolve) => {
        timer = this.timers.setTimeout(resolve, this.opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
      }),
    ]);
    if (timer !== null) this.timers.clearTimeout(timer);
    rec.ondataavailable = null;
    rec.onstop = null;
    rec.onerror = null;
    await session.writeChain;

    // The capture and the mix are not needed any more: release them before the (possibly slow) save.
    for (const t of session.owned) t.stop();
    session.mixer.dispose();
    session.remote.clear();

    let error: RecordingOutcome['error'] = reason === 'quota' ? 'quota' : reason === 'write' ? 'write' : null;
    let saved: SaveResult | null = null;
    try {
      saved = await session.sink.finish(durationMs);
    } catch (e: unknown) {
      error ??= isQuotaError(e) ? 'quota' : 'save';
      await session.sink.abort();
    }

    const { source } = session;
    this.session = null;
    this.publish('idle');
    this.emitState('idle', false);
    this.opts.announce(false);
    this.reportEnd(reason, error, saved !== null, source);
    return { saved, reason, error };
  }

  private reportEnd(reason: RecordingStopReason, error: RecordingOutcome['error'], saved: boolean, source: RecordingSource): void {
    if (error === 'quota') {
      if (saved) this.notice('error', 'quota', source, 'The recording stopped because there is not enough storage space. What was recorded so far was saved.');
      else this.notice('error', 'save_failed', source, 'The recording could not be saved.');
      return;
    }
    if (error === 'write') {
      if (saved) this.notice('error', 'write_failed', source, 'The recording stopped because the file could not be written. What was recorded so far was saved.');
      else this.notice('error', 'save_failed', source, 'The recording could not be saved.');
      return;
    }
    if (error === 'save') {
      this.notice('error', 'save_failed', source, 'The recording could not be saved.');
      return;
    }
    if (reason === 'recorder') {
      if (saved) this.notice('error', 'recorder_failed', source, 'The recording stopped because of an error. What was recorded so far was saved.');
      else this.notice('error', 'save_failed', source, 'The recording could not be saved.');
    }
    else if (reason === 'source-ended') this.notice('warn', 'source_ended', source, 'The recording stopped because the camera or the screen stopped.');
    else if (reason === 'source-changed') this.notice('warn', 'source_changed', source, 'The recording stopped because the camera changed.');
    else if (saved) this.notice('info', 'saved', source, 'The recording was saved.');
  }
}

/**
 * Display capture for a recording: the page itself is not offered as a surface (the call would be recorded inside the
 * call), and the capture audio leaves out what this page plays (`restrictOwnAudio`): the remote voices are mixed in by
 * the recorder, so they must not come in a second time through the tab audio. Members the browser does not know are
 * ignored by it; they are not in the TypeScript DOM types yet.
 */
export function recordingDisplayConstraints(): DisplayMediaStreamOptions {
  const base = buildDisplayConstraints({ quality: 'native', audio: true });
  const audio = typeof base.audio === 'object' ? { ...base.audio, restrictOwnAudio: true } : base.audio;
  return { ...base, audio, selfBrowserSurface: 'exclude' } as DisplayMediaStreamOptions;
}

function remoteKey(peerId: string, role: string): string {
  return `remote:${peerId}:${role}`;
}

