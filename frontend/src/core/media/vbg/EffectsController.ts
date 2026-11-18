/**
 * Facade of the virtual background used by the UI (through `app/services.ts`): resolves an asset id to a bitmap (preset or
 * stored custom image), drives the `VbgPipeline`, keeps an observable state and reports outcomes as notices. It has no
 * React and no store import: selection persistence and notices leave through the injected ports.
 *
 * Races: the LAST `setVirtualBackground` call wins (an older image that resolves late is closed, never installed).
 */
import type { AddResult, ImageErrorCode, ImageSummary } from './imageStore';
import { isAssetId, isCustomImageId, isPresetId, PRESETS } from './presets';
import type { VbgImage, VbgMode, VbgRevertReason, VbgStatus } from './VbgPipeline';

export type NoticeLevel = 'info' | 'warn' | 'error';

export interface EffectsState {
  /** What the user selected (and what is running or loading). */
  mode: VbgMode;
  /** Asset id of the selected image (`preset:*` or `custom:*`), `null` otherwise. */
  imageId: string | null;
  /** Pipeline state: `loading` while the model starts, `active` once frames flow. */
  status: VbgStatus;
  /** The camera is on but its video is NOT transmitted yet: the effect is being prepared (the real background is held back). */
  holdingVideo: boolean;
  /** An image is being resolved or a file is being saved. */
  busy: boolean;
  /** Stored custom images, newest first. */
  images: readonly ImageSummary[];
}

export interface EffectsDeps {
  pipeline: { setConfig(mode: VbgMode, image: VbgImage | null): void; reportQualityLimitation(reason: string | null | undefined): void; dispose(): void };
  store: {
    add(file: Parameters<AddFile>[0]): Promise<AddResult>;
    list(): Promise<ImageSummary[]>;
    load(id: string): Promise<{ bitmap: unknown; width: number; height: number } | null>;
    remove(id: string): Promise<void>;
  };
  /** Bitmap of a preset (`null` when it cannot be rendered). */
  renderPreset(id: string): Promise<VbgImage | null>;
  closeBitmap(bitmap: unknown): void;
  /** `code` is a `media.vbg_*` notice code; the UI shows `notice.<code>`. */
  notify(level: NoticeLevel, code: string, message: string): void;
  /** Save the selection (settings). */
  persist(mode: VbgMode, imageId: string | null): void;
}

type AddFile = (file: { size: number; name?: string; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }; arrayBuffer(): Promise<ArrayBuffer> }) => Promise<AddResult>;

const MESSAGES: Record<string, string> = {
  'media.vbg_failed': 'The background effect stopped working and was turned off.',
  'media.vbg_cpu': 'The background effect was turned off because the device is too busy.',
  'media.vbg_unsupported': 'This browser cannot apply a background effect.',
  'media.vbg_image_invalid': 'This image cannot be used: choose a PNG, JPEG or WebP picture that is not too large.',
  'media.vbg_image_quota': 'There is no room to save another background image.',
  'media.vbg_image_storage': 'Background images cannot be saved in this browser.',
  'media.vbg_image_missing': 'The selected background image is no longer available.',
};

const REVERT_CODE: Record<VbgRevertReason, string> = {
  cpu: 'media.vbg_cpu',
  unsupported: 'media.vbg_unsupported',
  model: 'media.vbg_failed',
  gpu: 'media.vbg_failed',
  frame: 'media.vbg_failed',
  internal: 'media.vbg_failed',
};

const IMAGE_CODE: Record<ImageErrorCode, string> = {
  type: 'media.vbg_image_invalid',
  too_large: 'media.vbg_image_invalid',
  dimensions: 'media.vbg_image_invalid',
  decode: 'media.vbg_image_invalid',
  quota: 'media.vbg_image_quota',
  limit: 'media.vbg_image_quota',
  storage: 'media.vbg_image_storage',
};

export class EffectsController {
  private state: EffectsState = { mode: 'off', imageId: null, status: 'off', holdingVideo: false, busy: false, images: [] };
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private disposedFlag = false;

  private isCurrent(seq: number): boolean {
    return seq === this.seq && !this.disposedFlag;
  }

  /** Read through a method so that TypeScript does not narrow it across `await`s. */
  private get disposed(): boolean {
    return this.disposedFlag;
  }

  constructor(private readonly deps: EffectsDeps) {}

  getState = (): EffectsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(patch: Partial<EffectsState>): void {
    const next = { ...this.state, ...patch };
    if (next.mode === this.state.mode && next.imageId === this.state.imageId && next.status === this.state.status && next.holdingVideo === this.state.holdingVideo && next.busy === this.state.busy && next.images === this.state.images) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  /** Ids of the built-in presets. */
  listPresets(): readonly string[] {
    return PRESETS.map((p) => p.id);
  }

  /** Pipeline status callback. */
  onPipelineStatus = (status: VbgStatus): void => {
    if (!this.disposed) this.set({ status });
  };

  /** Pipeline callback: the raw camera is held back (video not sent yet) or released. */
  onHolding = (holdingVideo: boolean): void => {
    if (!this.disposed) this.set({ holdingVideo });
  };

  /** Pipeline revert callback: the selection goes back to `off` and the user is told. */
  onRevert = (reason: VbgRevertReason): void => {
    if (this.disposed) return;
    this.seq++;
    this.set({ mode: 'off', imageId: null, busy: false });
    this.deps.persist('off', null);
    this.say('warn', REVERT_CODE[reason]);
  };

  /** Feed the camera sender's `qualityLimitationReason` (RK-1). */
  reportQualityLimitation(reason: string | null | undefined): void {
    if (!this.disposed) this.deps.pipeline.reportQualityLimitation(reason);
  }

  private say(level: NoticeLevel, code: string): void {
    this.deps.notify(level, code, MESSAGES[code] ?? MESSAGES['media.vbg_failed'] ?? '');
  }

  /** Select the effect. The last call wins. Never throws. */
  async setVirtualBackground(mode: VbgMode, imageId?: string | null): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.seq;
    if (mode !== 'image') {
      this.deps.pipeline.setConfig(mode, null);
      this.set({ mode, imageId: null, busy: false });
      this.deps.persist(mode, null);
      return;
    }
    if (!isAssetId(imageId)) {
      this.fallBackToOff('media.vbg_image_missing');
      return;
    }
    this.set({ busy: true });
    let image: VbgImage | null = null;
    try {
      image = isPresetId(imageId) ? await this.deps.renderPreset(imageId) : await this.deps.store.load(imageId);
    } catch {
      image = null;
    }
    if (!this.isCurrent(seq)) {
      if (image !== null) this.deps.closeBitmap(image.bitmap);
      return;
    }
    if (image === null) {
      this.fallBackToOff('media.vbg_image_missing');
      return;
    }
    this.deps.pipeline.setConfig('image', image);
    this.set({ mode: 'image', imageId, busy: false });
    this.deps.persist('image', imageId);
  }

  private fallBackToOff(code: string): void {
    this.deps.pipeline.setConfig('off', null);
    this.set({ mode: 'off', imageId: null, busy: false });
    this.deps.persist('off', null);
    this.say('warn', code);
  }

  /** Validate and store a user file. Does not select it. */
  async saveCustomImage(file: Parameters<AddFile>[0]): Promise<AddResult> {
    if (this.disposed) return { ok: false, code: 'storage' };
    this.set({ busy: true });
    const r = await this.deps.store.add(file);
    if (!r.ok) {
      this.set({ busy: false });
      this.say('warn', IMAGE_CODE[r.code]);
      return r;
    }
    await this.refreshImages();
    this.set({ busy: false });
    return r;
  }

  async deleteCustomImage(id: string): Promise<void> {
    if (this.disposed || !isCustomImageId(id)) return;
    await this.deps.store.remove(id);
    if (this.state.imageId === id) await this.setVirtualBackground('off');
    await this.refreshImages();
  }

  async refreshImages(): Promise<void> {
    try {
      const images = await this.deps.store.list();
      if (!this.disposed) this.set({ images });
    } catch {
      if (!this.disposed) this.set({ images: [] });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposedFlag = true;
    this.seq++;
    this.deps.pipeline.dispose();
    this.listeners.clear();
  }
}

