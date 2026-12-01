/* eslint-disable @typescript-eslint/no-restricted-imports -- a test harness wires the real engine (core) on purpose, like the test files of src/app */
/** Test harness of the annotation components (not imported by production code): real stores, bindings, session; fake network, clock, canvas. */
import { vi } from 'vitest';

import { ManualClock } from '../core/collab/annotations/testing';
import { createEventBus, type EventBus } from '../core/events/EventBus';
import { SignalingRequestError } from '../core/signaling/ack';
import type { ErrorCode } from '../core/signaling/protocol.gen';
import { buildAnnotations, setAnnotations, type AnnotationsHandle } from './services';
import { bindStores } from '../store/bindings';
import { collabStore } from '../store/collabStore';
import { peersStore } from '../store/peersStore';
import { roomStore } from '../store/roomStore';
import { joined, peerInfo, srv } from '../store/testing';
import { uiStore } from '../store/uiStore';
import { recorder } from '../features/annotate/tools/testing';

export const ME = '0190a5c2-7e00-7000-8000-0000000000aa';
export const OWNER = '0190a5c2-7e00-7000-8000-0000000000bb';
export const PEER = '0190a5c2-7e00-7000-8000-0000000000cc';

export interface Sent {
  kind: 'request' | 'event';
  type: string;
  payload: Record<string, unknown>;
}

export interface Harness {
  bus: EventBus;
  clock: ManualClock;
  sent: Sent[];
  handle: AnnotationsHandle;
  /** Canvas log of the last paint. */
  canvas: { log: string[] };
  /** Runs the animation frames that are waiting. */
  frames(): void;
  /** The tile changes size: the elements report the new box and the ResizeObserver of the overlay fires. */
  resizeTo(width: number, height: number): void;
  /** Answers of the fake hub: the code to refuse the next request of a type with. */
  refuse(type: string, code: string): void;
  dispose(): void;
}

export const media = (screen: boolean) => ({ hasAudio: true, hasVideo: true, audio: true, video: false, screen, hand: false, rec: false, privacy: false });

/** `box`: the size the elements report (happy-dom has no layout). */
export function setup(over: { box?: { width: number; height: number }; sharer?: 'owner' | 'self' | 'none'; owner?: string } = {}): Harness {
  const box = { ...(over.box ?? { width: 800, height: 450 }) };
  const observers: (() => void)[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    },
  );
  const sharer = over.sharer ?? 'owner';
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: ME });
  peersStore.getState().reset();
  collabStore.getState().reset();
  uiStore.getState().resetRoom();
  const bus = createEventBus();
  const unbind = bindStores(bus);
  const self = peerInfo(ME, { media: media(sharer === 'self') });
  const owner = peerInfo(OWNER, { media: media(sharer === 'owner') });
  bus.emit('room.joined', srv('room.joined', joined('r', self, [owner, peerInfo(PEER)])));

  const sent: Sent[] = [];
  const refusals = new Map<string, string>();
  const client = {
    request: (type: string, payload: unknown): Promise<never> => {
      sent.push({ kind: 'request', type, payload: payload as Record<string, unknown> });
      const code = refusals.get(type);
      if (code !== undefined) {
        refusals.delete(type);
        return Promise.reject(new SignalingRequestError(code as ErrorCode, code));
      }
      return Promise.resolve({ kind: 'ack', result: undefined } as never);
    },
    send: (type: string, payload: unknown): boolean => {
      sent.push({ kind: 'event', type, payload: payload as Record<string, unknown> });
      return true;
    },
  };
  const clock = new ManualClock();
  let n = 0;
  const handle = buildAnnotations({ bus, client: client as never, clock, newId: () => `ann${String(++n)}` });
  setAnnotations(handle.api);

  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    queue.length = 0;
  });
  // as in a browser: the drawing surface reports ITS OWN box (the content rectangle, from the custom properties the overlay sets on it);
  // every other element reports the tile
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('ae-annotate__surface')) {
      const px = (name: string): number => Number.parseFloat(this.style.getPropertyValue(name) || '0');
      const [x, y, w, hh] = [px('--ae-ann-x'), px('--ae-ann-y'), px('--ae-ann-w'), px('--ae-ann-h')];
      return { x, y, left: x, top: y, right: x + w, bottom: y + hh, width: w, height: hh, toJSON: () => ({}) };
    }
    return { x: 0, y: 0, left: 0, top: 0, right: box.width, bottom: box.height, width: box.width, height: box.height, toJSON: () => ({}) };
  });
  const canvas = { log: [] as string[] };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    const r = recorder();
    canvas.log = r.log;
    return r.ctx;
  });

  return {
    bus,
    clock,
    sent,
    handle,
    canvas,
    frames: () => {
      for (const cb of queue.splice(0)) cb(0);
    },
    resizeTo: (width, height) => {
      box.width = width;
      box.height = height;
      for (const cb of observers) cb();
    },
    refuse: (type, code) => {
      refusals.set(type, code);
    },
    dispose: () => {
      handle.dispose();
      setAnnotations(null);
      unbind();
    },
  };
}

export const startMode = (owner: string): void => {
  collabStore.getState().setAnnotate({ active: true, ownerPeerId: owner });
};
