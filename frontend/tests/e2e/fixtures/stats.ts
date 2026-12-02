import type { BrowserContext, Page } from '@playwright/test';

import { ladderFor } from '../../../src/core/webrtc/MeshController';

/**
 * Window of a participant onto its own RTCPeerConnections. The app keeps them inside the engine (no global), so the
 * tests tap the constructor before any page script runs: every connection created by the page is recorded, together with
 * the number of times it reached 'failed' (connection or ICE state). Read-only: the tap changes no behaviour.
 */
interface PcTap {
  pcs: RTCPeerConnection[];
  failures: string[];
  /** Offers applied with setRemoteDescription while signalingState was not 'stable': a real offer collision (glare). */
  collisions: number;
  /** setRemoteDescription({type:'rollback'}) and setLocalDescription({type:'rollback'}): the polite side giving way. */
  rollbacks: number;
}
declare global {
  interface Window {
    __aedesTap?: PcTap;
  }
}

/** Installs the tap on every page of the context (call before the first navigation). */
export async function installPeerConnectionTap(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    const tap: PcTap = { pcs: [], failures: [], collisions: 0, rollbacks: 0 };
    window.__aedesTap = tap;
    class Tapped extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        tap.pcs.push(this);
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- only the deprecated callback overload is flagged; the wrapper keeps the promise form
        const srd = this.setRemoteDescription.bind(this);
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- same wrapper
        this.setRemoteDescription = (d: RTCSessionDescriptionInit) => {
          if (d.type === 'offer' && this.signalingState !== 'stable') tap.collisions++;
          if (d.type === 'rollback') tap.rollbacks++;
          return srd(d);
        };
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- same wrapper
        const sld = this.setLocalDescription.bind(this);
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- same wrapper
        this.setLocalDescription = (d?: RTCLocalSessionDescriptionInit) => {
          if (d?.type === 'rollback') tap.rollbacks++;
          return sld(d);
        };
        this.addEventListener('connectionstatechange', () => {
          if (this.connectionState === 'failed') tap.failures.push('connectionState=failed');
        });
        this.addEventListener('iceconnectionstatechange', () => {
          if (this.iceConnectionState === 'failed') tap.failures.push('iceConnectionState=failed');
        });
      }
    }
    window.RTCPeerConnection = Tapped;
  });
}

export interface PcSnapshot {
  connectionState: RTCPeerConnectionState;
  signalingState: RTCSignalingState;
}

/** The pcs still open on this page (closed ones belong to peers that left). */
export function peerConnections(page: Page): Promise<PcSnapshot[]> {
  return page.evaluate(() =>
    (window.__aedesTap?.pcs ?? [])
      .filter((pc) => pc.connectionState !== 'closed')
      .map((pc) => ({ connectionState: pc.connectionState, signalingState: pc.signalingState })),
  );
}

/** Every 'failed' the page has seen on any pc since it loaded (empty = none). */
export function failuresOf(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(window.__aedesTap?.failures ?? [])]);
}

/** Collisions and rollbacks counted by the tap since the page loaded. */
export function negotiationCounters(page: Page): Promise<{ collisions: number; rollbacks: number }> {
  return page.evaluate(() => ({ collisions: window.__aedesTap?.collisions ?? 0, rollbacks: window.__aedesTap?.rollbacks ?? 0 }));
}

/**
 * Makes every open pc of the page need a renegotiation at the wall-clock instant `at` (ms since epoch): an extra inactive
 * transceiver fires 'negotiationneeded', and the app's Perfect Negotiation handler sends an offer. Called on two pages with
 * the same `at`, the two offers cross.
 */
export function forceRenegotiationAt(page: Page, at: number): Promise<void> {
  return page.evaluate((when) => {
    while (Date.now() < when) {
      /* spin to the shared instant: both pages are in the same OS clock */
    }
    for (const pc of window.__aedesTap?.pcs ?? []) if (pc.connectionState !== 'closed') pc.addTransceiver('video', { direction: 'inactive' });
  }, at);
}

export interface VideoEncoding {
  maxBitrate: number | undefined;
  maxFramerate: number | undefined;
  scaleResolutionDownBy: number | undefined;
}

/** Encoding parameters (`getParameters`) of every outgoing CAMERA video sender, one per open pc (screen senders carry no track until a share). */
export function cameraEncodings(page: Page): Promise<VideoEncoding[]> {
  return page.evaluate(() => {
    const out: VideoEncoding[] = [];
    for (const pc of window.__aedesTap?.pcs ?? []) {
      if (pc.connectionState === 'closed') continue;
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind !== 'video') continue;
        const e = sender.getParameters().encodings[0];
        if (e !== undefined) out.push({ maxBitrate: e.maxBitrate, maxFramerate: e.maxFramerate, scaleResolutionDownBy: e.scaleResolutionDownBy });
      }
    }
    return out;
  });
}

/** What the ladder of 01 section 6.5 prescribes for the camera of a peer with `remotePeers` remote peers (same table as the app). */
export function expectedCameraRung(remotePeers: number): { maxBitrate: number; maxFramerate: number } {
  const { video } = ladderFor(remotePeers);
  return { maxBitrate: video.camBitrate, maxFramerate: video.camFps };
}
