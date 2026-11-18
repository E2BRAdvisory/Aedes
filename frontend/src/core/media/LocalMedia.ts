/**
 * Local media owner (01 section 5.10): microphone, camera and screen. It never touches the mesh: every track swap
 * is published through the injected `onTrackChange(role, track)` port (R4, wired to `replaceTrack` by P4-T09) and
 * every user-visible outcome goes on the event bus (`media.devices|selected|local|permission|ptt|notice`).
 *
 * Invariants:
 *  - a new track is acquired, installed and published BEFORE the old one is stopped (device switch);
 *  - per slot (mic, cam) the LAST request wins: an older acquisition that resolves late is stopped, never installed;
 *  - after `dispose()` (or a stop) no track acquired by this object is live, no listener is left on a track,
 *    on `mediaDevices` or on the document, and the meter's AudioContext is closed;
 *  - camera off = `track.stop()`, microphone off = `track.enabled = false`.
 */
import type { EventBus, DeviceLists } from '../events/EventBus';
import { audioLadder, videoLadder, buildVideoConstraints, DEFAULT_AUDIO, DEFAULT_VIDEO, type AudioOptions, type Rung, type ScreenOptions, type VideoFps, type VideoOptions, type VideoQuality } from './constraints';
import { candidateOrder, classifyMediaError, DeviceWatcher, emptyDeviceLists, isBluetoothLabel, isDefaultAlias, REAL_TIMERS, type Timers } from './devices';
import { ScreenShare } from './screenShare';
import type { SinkController} from './sinkId';
import { type SinkElement } from './sinkId';
import type { AcquireResult, CamProcessor, MediaDevicesLike, MediaFailureCode, PlatformInfo, TrackChangePort, TransceiverRole, UserActivationLike } from './types';
import { DESKTOP_PLATFORM } from './types';
import { VolumeMeter } from './VolumeMeter';
import { createAudioContext } from './audioMix';
import type { AudioUnlock } from './audioUnlock';

export type MediaBus = Pick<EventBus, 'emit'>;
type Slot = 'mic' | 'cam';

/** Subset of `AudioUnlock` used here. */
type UnlockPort = Pick<AudioUnlock, 'watchContext' | 'forget'>;

export interface LocalMediaOptions {
  bus: MediaBus;
  onTrackChange: TrackChangePort;
  mediaDevices?: MediaDevicesLike | undefined;
  platform?: PlatformInfo;
  userActivation?: UserActivationLike | undefined;
  timers?: Timers;
  /** Factory for the meter context (default: `createAudioContext`). */
  createAudioContext?: () => AudioContext;
  meter?: Pick<VolumeMeter, 'attach' | 'detach' | 'dispose'>;
  /** Mic level 0..1 at 10 Hz (and 0 once when the mic stops). */
  onMicLevel?: (level: number) => void;
  /** Required: its target must be the real document so that a deferred `setSinkId` can wait for a gesture. */
  sink: SinkController;
  audioUnlock?: UnlockPort;
  /** Firefox cannot `applyConstraints` a new resolution reliably: re-acquire instead. */
  firefox?: boolean;
  video?: Partial<VideoOptions>;
  audio?: Partial<AudioOptions>;
  /** Optional camera processor (virtual background); can also be set later with `setCamProcessor`. */
  camProcessor?: CamProcessor;
}

interface SlotState {
  seq: number;
  track: MediaStreamTrack | null;
  stream: MediaStream | null;
  /** Device actually in use (may differ from the preference after a fallback). */
  deviceId: string | undefined;
  /** Device the user asked for last (preference). */
  wanted: string | undefined;
  release: (() => void) | null;
  autoRecover: number;
  /** Acquisitions in flight for this slot (start or select while the slot is still off). */
  inflight: number;
  recoverTimer: unknown;
}

interface Acquired {
  stream: MediaStream;
  track: MediaStreamTrack;
  deviceId: string | undefined;
  requested: string | undefined;
}

const MAX_AUTO_RECOVER = 2;
const RECOVER_STABLE_MS = 10_000;
const ROLE: Record<Slot, 'mic' | 'cam'> = { mic: 'mic', cam: 'cam' };
const SOURCE: Record<Slot, 'audio' | 'video'> = { mic: 'audio', cam: 'video' };

const MESSAGES: Record<string, string> = {
  'media.denied': 'Permission to use the camera or microphone was denied.',
  'media.not_found': 'No matching camera or microphone was found.',
  'media.busy': 'The camera or microphone is in use by another application.',
  'media.type': 'The media request was not valid.',
  'media.security': 'The browser blocked access to the camera or microphone.',
  'media.unsupported': 'This browser cannot capture this kind of media.',
  'media.activation': 'Sharing the screen must be started from a click or a key press.',
  'media.unknown': 'The camera or microphone could not be started.',
  'media.screen_denied': 'Screen sharing was cancelled or not allowed.',
  'media.device_busy': 'The selected device is busy, another one is in use instead.',
  'media.device_lost': 'The device was disconnected.',
  'media.bluetooth_mic': 'A Bluetooth microphone lowers the audio quality of the whole headset.',
  'media.mic_muted_by_system': 'The microphone is muted by the system.',
  'media.sink_unsupported': 'This browser cannot choose the audio output.',
  'media.sink_failed': 'The audio output could not be changed.',
};

export class LocalMedia {
  private readonly bus: MediaBus;
  private readonly platform: PlatformInfo;
  private readonly slots: Record<Slot, SlotState> = { mic: this.newSlot(), cam: this.newSlot() };
  private readonly screen: ScreenShare;
  private readonly watcher: DeviceWatcher | null;
  private readonly meter: Pick<VolumeMeter, 'attach' | 'detach' | 'dispose'>;
  private readonly sink: SinkController;
  private readonly timers: Timers;
  private video: VideoOptions;
  private audio: AudioOptions;
  private devices: DeviceLists = emptyDeviceLists();
  private micWanted = true;
  /** Last `wanted` published with `media.local`. */
  private wantedEmitted = true;
  private ptt = { enabled: false, pressed: false };
  private readonly warnedBluetooth = new Set<string>();
  private screenActive = false;
  private camProcessor: CamProcessor | null = null;
  private disposedFlag = false;
  /** Read through a method so that TypeScript does not narrow it across `await`s. */
  private isDisposed(): boolean {
    return this.disposedFlag;
  }

  constructor(private readonly opts: LocalMediaOptions) {
    this.bus = opts.bus;
    this.platform = opts.platform ?? DESKTOP_PLATFORM;
    this.timers = opts.timers ?? REAL_TIMERS;
    this.video = { ...DEFAULT_VIDEO, ...opts.video };
    this.audio = { ...DEFAULT_AUDIO, ...opts.audio };
    const md = opts.mediaDevices;
    this.watcher =
      md === undefined
        ? null
        : new DeviceWatcher({ mediaDevices: md, platform: this.platform, timers: this.timers, onDevices: (l) => { this.onDevices(l); } });
    this.screen = new ScreenShare({
      mediaDevices: md ?? { getUserMedia: () => Promise.reject(new TypeError('no mediaDevices')), enumerateDevices: () => Promise.resolve([]), addEventListener: () => undefined, removeEventListener: () => undefined },
      userActivation: opts.userActivation,
      onEnded: (which) => { this.onScreenEnded(which); },
    });
    const makeCtx = opts.createAudioContext ?? (() => createAudioContext());
    this.meter =
      opts.meter ??
      new VolumeMeter({
        createContext: () => {
          const ctx = makeCtx();
          opts.audioUnlock?.watchContext(ctx);
          return ctx;
        },
        onContextReleased: (ctx) => { opts.audioUnlock?.forget(ctx); },
        onLevel: (l) => { opts.onMicLevel?.(l); },
        timers: this.timers,
      });
    this.sink = opts.sink;
    this.camProcessor = opts.camProcessor ?? null;
  }

  private newSlot(): SlotState {
    return { seq: 0, track: null, stream: null, deviceId: undefined, wanted: undefined, release: null, autoRecover: 0, inflight: 0, recoverTimer: null };
  }

  // ------------------------------------------------------------------------------------------------ queries
  getTrack(role: TransceiverRole): MediaStreamTrack | null {
    if (role === 'mic') return this.slots.mic.track;
    if (role === 'cam') return this.slots.cam.track;
    const cap = this.screen.capture;
    return role === 'screen' ? (cap?.video ?? null) : (cap?.audio ?? null);
  }

  getStream(role: 'mic' | 'cam' | 'screen'): MediaStream | null {
    return role === 'screen' ? (this.screen.capture?.stream ?? null) : this.slots[role].stream;
  }

  /** Device in use for a slot (after fallbacks), or `undefined`. */
  activeDeviceId(slot: Slot): string | undefined {
    return this.slots[slot].deviceId;
  }

  get deviceLists(): DeviceLists {
    return this.devices;
  }

  get isScreenSharing(): boolean {
    return this.screenActive;
  }

  // ------------------------------------------------------------------------------------------------ devices
  /** Enumerate now and keep listening to `devicechange`. Never rejects. */
  async refreshDevices(): Promise<void> {
    await this.watcher?.refresh();
  }

  private onDevices(lists: DeviceLists): void {
    if (this.isDisposed()) return;
    this.devices = lists;
    this.bus.emit('media.devices', { devices: lists });
    // Hot removal: a device in use that vanished from a labelled list is gone even if `ended` did not fire.
    const labelled = [...lists.audioinput, ...lists.videoinput].some((d) => d.label !== '');
    if (!labelled) return;
    for (const slot of ['mic', 'cam'] as const) {
      const s = this.slots[slot];
      const list = slot === 'mic' ? lists.audioinput : lists.videoinput;
      if (s.track !== null && s.deviceId !== undefined && !isDefaultAlias(s.deviceId) && !list.some((d) => d.deviceId === s.deviceId)) {
        void this.handleLost(slot, s.track);
      }
    }
  }

  /** Apply saved selections without prompting for permission: stored only; applied on the next start. */
  restoreSelection(sel: { mic?: string | null; cam?: string | null; speaker?: string | null }): void {
    if (this.isDisposed()) return;
    if (sel.mic !== null && sel.mic !== undefined && this.slots.mic.track === null) this.slots.mic.wanted = sel.mic;
    if (sel.cam !== null && sel.cam !== undefined && this.slots.cam.track === null) this.slots.cam.wanted = sel.cam;
    if (sel.speaker !== null && sel.speaker !== undefined && sel.speaker !== '') void this.selectSpeaker(sel.speaker);
  }

  // ------------------------------------------------------------------------------------------------ start / stop
  async startMic(deviceId?: string): Promise<AcquireResult<MediaStreamTrack>> {
    return this.start('mic', deviceId);
  }

  async startCam(deviceId?: string): Promise<AcquireResult<MediaStreamTrack>> {
    return this.start('cam', deviceId);
  }

  private async start(slot: Slot, deviceId: string | undefined): Promise<AcquireResult<MediaStreamTrack>> {
    if (this.isDisposed()) return { ok: false, code: 'superseded' };
    const s = this.slots[slot];
    if (deviceId !== undefined) s.wanted = deviceId;
    s.autoRecover = 0;
    return this.acquireAndInstall(slot, s.wanted);
  }

  stopCam(): void {
    this.stopSlot('cam');
  }

  stopMic(): void {
    this.stopSlot('mic');
  }

  private stopSlot(slot: Slot): void {
    const s = this.slots[slot];
    s.seq++; // invalidates an acquisition in flight
    const had = s.track !== null;
    this.releaseSlot(s);
    if (slot === 'mic') this.meter.detach();
    if (had) this.publish(slot, null, null);
  }

  /** Drop track + listeners of a slot and stop the track. */
  private releaseSlot(s: SlotState): void {
    if (s.recoverTimer !== null) this.timers.clearTimeout(s.recoverTimer);
    s.recoverTimer = null;
    s.release?.();
    s.release = null;
    s.track?.stop();
    s.track = null;
    s.stream = null;
    s.deviceId = undefined;
  }

  private publish(slot: Slot, track: MediaStreamTrack | null, stream: MediaStream | null): void {
    // an effect that is configured keeps the raw camera off the senders until its first processed frame (or its failure)
    const held = slot === 'cam' && track !== null && this.camProcessor?.holdsRaw?.() === true;
    if (!held) this.opts.onTrackChange(ROLE[slot], track);
    if (slot === 'mic') this.wantedEmitted = this.micWanted;
    this.bus.emit('media.local', { role: ROLE[slot], stream, enabled: track !== null && track.enabled, ...(slot === 'mic' ? { wanted: this.micWanted } : {}) });
    // the processor sees the raw track only after it was published (its own output replaces it later, on its schedule)
    if (slot === 'cam') {
      if (track === null) this.camProcessor?.detach();
      else this.camProcessor?.attach(track, (out) => { this.onCamProcessed(track, out); });
    }
  }

  /** The processor swapped its output (or reverted with `null`). Stale calls (the raw track was replaced) are ignored. */
  private onCamProcessed(raw: MediaStreamTrack, out: MediaStreamTrack | null): void {
    const s = this.slots.cam;
    if (this.isDisposed() || s.track !== raw) return;
    this.opts.onTrackChange('cam', out ?? raw);
    const stream = out !== null && typeof MediaStream !== 'undefined' ? new MediaStream([out]) : s.stream;
    this.bus.emit('media.local', { role: 'cam', stream, enabled: raw.enabled });
  }

  /**
   * Install, replace or remove (`null`) the camera processor. With a live camera the raw track is re-published first and
   * the previous processor detached afterwards; the new one attaches to the raw track.
   */
  setCamProcessor(processor: CamProcessor | null): void {
    const previous = this.camProcessor;
    if (previous === processor) return;
    this.camProcessor = processor;
    const s = this.slots.cam;
    if (!this.isDisposed() && s.track !== null) {
      // same rule as `publish`: a processor that holds the raw camera back (effect configured) must not see the real
      // background republished; the previous processor's output is stopped by its `detach` below, never replaced by the raw track
      if (processor?.holdsRaw?.() !== true) this.opts.onTrackChange('cam', s.track);
      this.bus.emit('media.local', { role: 'cam', stream: s.stream, enabled: s.track.enabled });
    }
    previous?.detach();
    if (!this.isDisposed() && s.track !== null) {
      const raw = s.track;
      processor?.attach(raw, (out) => { this.onCamProcessed(raw, out); });
    }
  }

  // ------------------------------------------------------------------------------------------------ selection
  /** User picks a device. Mic/cam: the new track replaces the old one only after it was acquired. */
  async selectDevice(kind: 'mic' | 'cam' | 'speaker', deviceId: string): Promise<AcquireResult<true>> {
    if (this.isDisposed()) return { ok: false, code: 'superseded' };
    if (kind === 'speaker') {
      const r = await this.selectSpeaker(deviceId);
      return r ? { ok: true, value: true } : { ok: false, code: 'unsupported' };
    }
    const s = this.slots[kind];
    s.wanted = deviceId;
    s.autoRecover = 0;
    this.bus.emit('media.selected', kind === 'mic' ? { mic: deviceId } : { cam: deviceId });
    if (s.track === null) {
      // A start in flight is replaced, not cancelled: the slot ends up on the chosen device.
      if (s.inflight === 0) return { ok: true, value: true };
    }
    const r = await this.acquireAndInstall(kind, deviceId);
    return r.ok ? { ok: true, value: true } : r;
  }

  async selectSpeaker(deviceId: string): Promise<boolean> {
    const r = await this.sink.set(deviceId);
    if (this.isDisposed()) return false;
    if (r === 'applied') {
      this.bus.emit('media.selected', { speaker: deviceId });
      return true;
    }
    if (r === 'unsupported') this.notice('info', 'media.sink_unsupported', 'speaker');
    else if (r !== 'deferred' && r !== 'disposed') this.notice('warn', 'media.sink_failed', 'speaker', deviceId);
    return false;
  }

  /** Elements that play remote audio (`setSinkId` target). */
  registerOutput(el: SinkElement): void {
    this.sink.add(el);
  }
  unregisterOutput(el: SinkElement): void {
    this.sink.remove(el);
  }

  // ------------------------------------------------------------------------------------------------ constraints
  async setVideoQuality(quality: VideoQuality, fps: VideoFps): Promise<void> {
    this.video = { ...this.video, quality, fps };
    const s = this.slots.cam;
    const track = s.track;
    if (this.isDisposed() || track === null) return;
    if (!this.opts.firefox) {
      const c = buildVideoConstraints({ ...this.video, deviceId: undefined }, this.platform);
      try {
        await track.applyConstraints(c);
        return;
      } catch {
        if (s.track !== track || this.isDisposed()) return;
      }
    }
    await this.acquireAndInstall('cam', s.deviceId ?? s.wanted);
  }

  /** Change echo cancellation / AGC / native noise suppression / RNNoise state. */
  async setAudioProcessing(patch: Partial<AudioOptions>): Promise<void> {
    this.audio = { ...this.audio, ...patch };
    const s = this.slots.mic;
    const track = s.track;
    if (this.isDisposed() || track === null) return;
    const rung = audioLadder({ ...this.audio, deviceId: undefined }, this.platform)[0];
    if (rung !== undefined && rung.constraints !== true) {
      try {
        await track.applyConstraints(rung.constraints);
        return;
      } catch {
        if (s.track !== track || this.isDisposed()) return;
      }
    }
    await this.acquireAndInstall('mic', s.deviceId ?? s.wanted);
  }

  // ------------------------------------------------------------------------------------------------ mic on/off, PTT
  /** Mic off keeps the track and the sender, only `enabled` flips. */
  setMicEnabled(on: boolean): void {
    this.micWanted = on;
    this.applyMic();
  }

  setPushToTalk(enabled: boolean): void {
    this.ptt = { enabled, pressed: false };
    this.bus.emit('media.ptt', { pressed: false });
    this.applyMic();
  }

  /** Key/button state of push-to-talk; ignored when PTT is off. */
  pttPress(down: boolean): void {
    if (!this.ptt.enabled || this.ptt.pressed === down) return;
    this.ptt.pressed = down;
    this.bus.emit('media.ptt', { pressed: down });
    this.applyMic();
  }

  private applyMic(): void {
    const s = this.slots.mic;
    if (this.isDisposed() || s.track === null) return;
    const enabled = this.micWanted && (!this.ptt.enabled || this.ptt.pressed);
    const changed = s.track.enabled !== enabled;
    if (!changed && this.wantedEmitted === this.micWanted) return;
    if (changed) {
      s.track.enabled = enabled;
      // a disabled mic has nothing to measure: no 10 Hz work, level 0
      if (enabled && s.stream !== null) void this.meter.attach(s.track, s.stream);
      else this.meter.detach();
    }
    this.wantedEmitted = this.micWanted;
    this.bus.emit('media.local', { role: 'mic', stream: s.stream, enabled, wanted: this.micWanted });
  }

  // ------------------------------------------------------------------------------------------------ acquisition
  private async acquireAndInstall(slot: Slot, wanted: string | undefined): Promise<AcquireResult<MediaStreamTrack>> {
    const s = this.slots[slot];
    s.inflight++;
    let r: AcquireResult<Acquired>;
    try {
      r = await this.acquire(slot, wanted);
    } finally {
      s.inflight--;
    }
    if (!r.ok) return r;
    this.install(slot, r.value);
    return { ok: true, value: r.value.track };
  }

  private rungs(slot: Slot, deviceId: string | undefined): Rung[] {
    return slot === 'mic' ? audioLadder({ ...this.audio, deviceId }, this.platform) : videoLadder({ ...this.video, deviceId }, this.platform);
  }

  private async acquire(slot: Slot, wanted: string | undefined): Promise<AcquireResult<Acquired>> {
    const s = this.slots[slot];
    const seq = ++s.seq;
    const md = this.opts.mediaDevices;
    if (md === undefined) return this.fail(slot, 'unsupported');
    // Fallback candidates come from the device list: enumerate first when it has never been read.
    if (this.devices.audioinput.length + this.devices.videoinput.length === 0) {
      await this.refreshDevices();
      if (this.isDisposed() || seq !== s.seq) return { ok: false, code: 'superseded' };
    }
    const list = slot === 'mic' ? this.devices.audioinput : this.devices.videoinput;
    let last: MediaFailureCode = 'not-found';
    for (const candidate of candidateOrder(list, wanted)) {
      const ladder = this.rungs(slot, candidate);
      let i = 0;
      while (i < ladder.length) {
        const rung = ladder[i];
        if (rung === undefined) break;
        if (this.isDisposed() || seq !== s.seq) return { ok: false, code: 'superseded' };
        let stream: MediaStream;
        try {
          stream = await md.getUserMedia(slot === 'mic' ? { audio: rung.constraints } : { video: rung.constraints });
        } catch (e) {
          if (this.isDisposed() || seq !== s.seq) return { ok: false, code: 'superseded' };
          const c = classifyMediaError(e);
          last = c.code;
          if (c.code === 'busy') break; // device taken: next device
          if (c.code === 'not-found') {
            const jump = c.constraint === 'deviceId' && rung.keepsDevice ? ladder.findIndex((r) => !r.keepsDevice) : -1;
            i = jump > i ? jump : i + 1;
            continue;
          }
          return this.fail(slot, c.code); // denied, type, security, unknown: no retry
        }
        const track = (slot === 'mic' ? stream.getAudioTracks() : stream.getVideoTracks())[0];
        if (this.isDisposed() || seq !== s.seq || track === undefined) {
          for (const t of stream.getTracks()) t.stop();
          if (this.isDisposed() || seq !== s.seq) return { ok: false, code: 'superseded' };
          last = 'unknown';
          break;
        }
        return { ok: true, value: { stream, track, deviceId: track.getSettings().deviceId ?? candidate, requested: wanted } };
      }
    }
    return this.fail(slot, last);
  }

  private fail(slot: Slot, code: MediaFailureCode): AcquireResult<never> {
    const known = `media.${code === 'not-found' ? 'not_found' : code}`;
    this.notice('error', known, SOURCE[slot]);
    if (code === 'denied') this.bus.emit('media.permission', { kind: SOURCE[slot], state: 'denied' });
    else if (code === 'unsupported') this.bus.emit('media.permission', { kind: SOURCE[slot], state: 'unavailable' });
    return { ok: false, code };
  }

  private install(slot: Slot, a: Acquired): void {
    const s = this.slots[slot];
    const old = { track: s.track, release: s.release };
    const track = a.track;
    const onEnded = (): void => {
      void this.handleLost(slot, track);
    };
    const onMute = (): void => {
      if (slot === 'mic' && s.track === track) this.notice('warn', 'media.mic_muted_by_system', 'audio', s.deviceId);
    };
    track.addEventListener('ended', onEnded);
    if (slot === 'mic') track.addEventListener('mute', onMute);
    s.release = () => {
      track.removeEventListener('ended', onEnded);
      track.removeEventListener('mute', onMute);
    };
    s.track = track;
    s.stream = a.stream;
    s.deviceId = a.deviceId;
    if (slot === 'mic') track.enabled = this.micWanted && (!this.ptt.enabled || this.ptt.pressed);
    // publish first, stop the old track afterwards: the sender never holds a stopped track
    this.publish(slot, track, a.stream);
    old.release?.();
    old.track?.stop();
    this.bus.emit('media.permission', { kind: SOURCE[slot], state: 'granted' });
    if (a.requested !== undefined && a.deviceId !== undefined && a.deviceId !== a.requested && !isDefaultAlias(a.requested)) {
      this.notice('warn', 'media.device_busy', SOURCE[slot], a.deviceId);
    }
    if (slot === 'mic') {
      const label = track.label;
      const id = a.deviceId ?? label;
      if (isBluetoothLabel(label) && !this.warnedBluetooth.has(id)) {
        this.warnedBluetooth.add(id);
        this.notice('warn', 'media.bluetooth_mic', 'audio', a.deviceId);
      }
      void this.meter.attach(track, a.stream);
    }
    void this.refreshDevices(); // labels are available now
  }

  /** The track ended (unplugged, revoked) or its device vanished from the list. */
  private async handleLost(slot: Slot, track: MediaStreamTrack): Promise<void> {
    const s = this.slots[slot];
    if (this.isDisposed() || s.track !== track) return; // stale: already replaced or stopped
    if (slot === 'mic' && s.autoRecover < MAX_AUTO_RECOVER) {
      s.autoRecover++;
      const r = await this.acquireAndInstall('mic', s.wanted);
      if (r.ok) {
        // "2 consecutive attempts": the budget comes back once the recovered track stayed alive
        const recovered = r.value;
        if (s.recoverTimer !== null) this.timers.clearTimeout(s.recoverTimer);
        s.recoverTimer = this.timers.setTimeout(() => {
          s.recoverTimer = null;
          if (s.track === recovered) s.autoRecover = 0;
        }, RECOVER_STABLE_MS);
        return;
      }
      if (r.code === 'superseded') return;
      if (r.code === 'denied') {
        // acquire already reported the denial: no second "device lost" notice
        if (s.track === track) this.stopSlot(slot);
        return;
      }
    }
    if (s.track !== track || this.isDisposed()) return;
    this.notice('error', 'media.device_lost', SOURCE[slot], s.deviceId);
    this.stopSlot(slot);
  }

  // ------------------------------------------------------------------------------------------------ screen
  /** Must be called from a user gesture. */
  async startScreen(options: ScreenOptions): Promise<AcquireResult<true>> {
    if (this.isDisposed()) return { ok: false, code: 'superseded' };
    const r = await this.screen.start(options);
    if (this.isDisposed()) {
      this.screen.stop();
      return { ok: false, code: 'superseded' };
    }
    if (!r.ok) {
      if (r.code !== 'superseded') {
        this.notice(r.code === 'denied' ? 'warn' : 'error', r.code === 'denied' ? 'media.screen_denied' : `media.${r.code === 'not-found' ? 'not_found' : r.code}`, 'screen');
        if (r.code === 'denied') this.bus.emit('media.permission', { kind: 'screen', state: 'denied' });
      }
      return r;
    }
    this.screenActive = true;
    this.opts.onTrackChange('screen', r.value.video);
    this.opts.onTrackChange('screen-audio', r.value.audio);
    this.bus.emit('media.permission', { kind: 'screen', state: 'granted' });
    this.bus.emit('media.local', { role: 'screen', stream: r.value.stream, enabled: true });
    return { ok: true, value: true };
  }

  stopScreen(): void {
    this.screen.stop();
    this.releaseScreenPublication();
  }

  private releaseScreenPublication(): void {
    if (!this.screenActive) return;
    this.screenActive = false;
    this.opts.onTrackChange('screen', null);
    this.opts.onTrackChange('screen-audio', null);
    this.bus.emit('media.local', { role: 'screen', stream: null, enabled: false });
  }

  private onScreenEnded(which: 'video' | 'audio'): void {
    if (this.isDisposed()) return;
    if (which === 'video') this.releaseScreenPublication();
    else this.opts.onTrackChange('screen-audio', null);
  }

  // ------------------------------------------------------------------------------------------------ misc
  private notice(level: 'info' | 'warn' | 'error', code: string, source: 'audio' | 'video' | 'screen' | 'speaker', deviceId?: string): void {
    const message = MESSAGES[code] ?? MESSAGES['media.unknown'] ?? '';
    this.bus.emit('media.notice', deviceId === undefined ? { level, code, source, message } : { level, code, source, message, deviceId });
  }

  /** Stop everything and release every listener. Idempotent; later calls resolve `superseded`. */
  dispose(): void {
    if (this.isDisposed()) return;
    const wasScreen = this.screenActive;
    this.screen.stop();
    for (const slot of ['mic', 'cam'] as const) {
      const s = this.slots[slot];
      s.seq++;
      const had = s.track !== null;
      this.releaseSlot(s);
      if (had) this.publish(slot, null, null);
    }
    if (wasScreen) this.releaseScreenPublication();
    this.disposedFlag = true;
    this.meter.dispose();
    this.watcher?.dispose();
    this.sink.dispose();
  }
}
