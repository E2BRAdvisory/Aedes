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
  /** Calls of `restartIce()` (the app asks for an ICE restart; each one is an offer with new credentials). */
  restarts: number;
  /** `restartIce()` calls per pc, indexed like `pcs` (a rebuilt pair is a new index). */
  pcRestarts: number[];
  /** Every offer applied with setRemoteDescription, in any state: the offers this page has received. */
  offers: number;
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
    const tap: PcTap = { pcs: [], failures: [], collisions: 0, rollbacks: 0, restarts: 0, pcRestarts: [], offers: 0 };
    window.__aedesTap = tap;
    class Tapped extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        const index = tap.pcs.push(this) - 1;
        tap.pcRestarts[index] = 0;
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- only the deprecated callback overload is flagged; the wrapper keeps the promise form
        const srd = this.setRemoteDescription.bind(this);
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- same wrapper
        this.setRemoteDescription = (d: RTCSessionDescriptionInit) => {
          if (d.type === 'offer') tap.offers++;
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
        const restartIce = this.restartIce.bind(this);
        this.restartIce = () => {
          tap.restarts++;
          tap.pcRestarts[index] = (tap.pcRestarts[index] ?? 0) + 1;
          restartIce();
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

/** How many times the page asked for an ICE restart, and how many RTCPeerConnections it has created since it loaded (a rebuild creates one). */
export function iceCounters(page: Page): Promise<{ restarts: number; created: number }> {
  return page.evaluate(() => ({ restarts: window.__aedesTap?.restarts ?? 0, created: window.__aedesTap?.pcs.length ?? 0 }));
}

/** Offers this page has received and applied since it loaded (see `PcTap.offers`). */
export function offersReceived(page: Page): Promise<number> {
  return page.evaluate(() => window.__aedesTap?.offers ?? 0);
}

/** `restartIce()` calls made on the first `n` pcs of the page (the ones that existed before a rebuild). */
export function restartsOfFirst(page: Page, n: number): Promise<number> {
  return page.evaluate((count) => (window.__aedesTap?.pcRestarts ?? []).slice(0, count).reduce((a, b) => a + b, 0), n);
}

/** One renegotiation now on every open pc of the page: the offer travels to the other side through the server (`webrtc.offer`). */
export function renegotiateOnce(page: Page): Promise<void> {
  return page.evaluate(() => {
    for (const pc of window.__aedesTap?.pcs ?? []) if (pc.connectionState !== 'closed') pc.addTransceiver('video', { direction: 'inactive' });
  });
}
