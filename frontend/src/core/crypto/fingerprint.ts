/**
 * DTLS fingerprint attestation (02 section 2.6 "DTLS fingerprint attestation", line 335; 01 section 4.8 line 1065).
 *
 *   fpAuth = base64url(HMAC-SHA256(K_fp, senderPeerId "\n" targetPeerId "\n" <sorted a=fingerprint lines>))
 *
 * `senderPeerId` is the peer that produced the description, `targetPeerId` the one that receives it, so an attestation
 * of the pair (A, B) does not verify as (B, A) or for any other pair; `K_fp` is salted with the main room id, so it
 * does not verify in another room. The generation is bound through the fingerprints themselves: every generation is a
 * new `RTCPeerConnection` with a new DTLS certificate, and `PeerSession` drops a description whose `gen` is not the
 * current one before this hook runs (the spec formula has no `gen` member and is implemented as written).
 *
 * Canonical lines: each `a=fingerprint:<hash> <hex>` line of the SDP (session or media level, any case, any run of
 * spaces or tabs, CRLF or LF) becomes `a=fingerprint:<hash lower case> <HEX upper case>`; the distinct lines are sorted
 * and joined with "\n". Stricter than the spec asks (ambiguity resolved by refusing): the SDP must hold exactly ONE
 * distinct fingerprint, with a SHA-2 hash and well-formed colon-separated hex; none, two different ones, or a malformed
 * one is refused. A missing `fpAuth` in a room with `#clavis` is refused too (downgrade).
 *
 * Both operations are local WebCrypto calls (HMAC over a few hundred bytes), far below `OP_TIMEOUT_MS` of PeerSession.
 */
import type { ClavisKey } from './clavis';

const HASHES = new Set(['sha-256', 'sha-384', 'sha-512']);
const LINE = /^a=fingerprint:[ \t]*([A-Za-z0-9-]+)[ \t]+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2})+)[ \t]*$/;
const SDP_MAX = 256 * 1024;

/**
 * The canonical fingerprint line of `sdp`, or `null` when there is none, more than one distinct, or one that is
 * malformed. Never throws.
 */
export function canonicalFingerprintLines(sdp: string): string | null {
  if (sdp.length === 0 || sdp.length > SDP_MAX) return null;
  const found = new Set<string>();
  for (const raw of sdp.split(/\r\n|\n|\r/)) {
    if (!/^a=fingerprint:/i.test(raw.trimStart())) continue;
    const m = LINE.exec(raw.trim().replace(/^a=fingerprint:/i, 'a=fingerprint:'));
    if (m === null) return null;
    const hash = (m[1] ?? '').toLowerCase();
    if (!HASHES.has(hash)) return null;
    found.add(`a=fingerprint:${hash} ${(m[2] ?? '').toUpperCase()}`);
  }
  if (found.size !== 1) return null;
  return [...found].sort().join('\n');
}

/** The MAC input: sender, target and the canonical lines (UTF-8). */
export function fingerprintAttestationData(senderPeerId: string, targetPeerId: string, lines: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${senderPeerId}\n${targetPeerId}\n${lines}`);
}

/** Structural twin of `FpAuthHook` of `PeerSession` (kept apart so that `core/crypto` has no import of `core/webrtc`). */
export interface FingerprintAuth {
  sign(sdp: string, kind: 'offer' | 'answer'): Promise<string>;
  verify(sdp: string, kind: 'offer' | 'answer', fpAuth: string | undefined): Promise<boolean>;
}

/**
 * Hook for the `PeerSession` of the pair (`selfId`, `remoteId`). `sign` throws when our own description has no usable
 * fingerprint (the description is then not sent); `verify` never throws.
 */
export function createFingerprintAuth(key: ClavisKey, selfId: string, remoteId: string): FingerprintAuth {
  return {
    async sign(sdp) {
      const lines = canonicalFingerprintLines(sdp);
      if (lines === null) throw new Error('fpAuth: the local description has no usable DTLS fingerprint');
      return key.signFingerprint(fingerprintAttestationData(selfId, remoteId, lines));
    },
    async verify(sdp, _kind, fpAuth) {
      if (fpAuth === undefined || fpAuth === '') return false;
      const lines = canonicalFingerprintLines(sdp);
      if (lines === null) return false;
      return key.verifyFingerprint(fpAuth, fingerprintAttestationData(remoteId, selfId, lines));
    },
  };
}
