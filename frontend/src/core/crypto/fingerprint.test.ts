import { describe, expect, it } from 'vitest';

import { OP_TIMEOUT_MS } from '../webrtc/PeerSession';
import { ID_A, ID_B, makePair } from '../webrtc/testing/harness';
import { ClavisKey } from './clavis';
import { canonicalFingerprintLines, createFingerprintAuth, fingerprintAttestationData } from './fingerprint';

const RAW = Uint8Array.from({ length: 32 }, (_, i) => i);
const OTHER = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const ROOM = 'ae-room-1';
const FP = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const sdp = (...lines: string[]): string => ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', ...lines, 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0'].join('\r\n') + '\r\n';
const LINE = `a=fingerprint:sha-256 ${FP}`;

describe('canonicalFingerprintLines', () => {
  it('normalises case, spaces, tabs and line endings', () => {
    const canonical = `a=fingerprint:sha-256 ${FP}`;
    expect(canonicalFingerprintLines(sdp(LINE))).toBe(canonical);
    expect(canonicalFingerprintLines(sdp(`A=Fingerprint:SHA-256   ${FP.toLowerCase()}  `))).toBe(canonical);
    expect(canonicalFingerprintLines(sdp(`a=fingerprint:sha-256\t${FP}`))).toBe(canonical);
    expect(canonicalFingerprintLines(sdp(LINE).replaceAll('\r\n', '\n'))).toBe(canonical);
    expect(canonicalFingerprintLines(sdp(LINE).replaceAll('\r\n', '\r'))).toBe(canonical);
  });

  it('the same fingerprint repeated per m-section is one fingerprint', () => {
    expect(canonicalFingerprintLines(sdp(LINE, LINE, LINE.toLowerCase()))).toBe(`a=fingerprint:sha-256 ${FP}`);
  });

  it('refuses none, two different ones, a malformed one, a weak hash and absurd input', () => {
    expect(canonicalFingerprintLines(sdp())).toBeNull();
    expect(canonicalFingerprintLines('')).toBeNull();
    expect(canonicalFingerprintLines(sdp(LINE, `a=fingerprint:sha-256 ${FP.replace('AA', 'AB')}`))).toBeNull();
    expect(canonicalFingerprintLines(sdp(LINE, `a=fingerprint:sha-512 ${FP}`))).toBeNull();
    expect(canonicalFingerprintLines(sdp('a=fingerprint:sha-256 ZZ:11'))).toBeNull();
    expect(canonicalFingerprintLines(sdp('a=fingerprint:sha-256'))).toBeNull();
    expect(canonicalFingerprintLines(sdp(`a=fingerprint:sha-1 ${FP}`))).toBeNull();
    expect(canonicalFingerprintLines(sdp(`a=fingerprint:md5 ${FP}`))).toBeNull();
    expect(canonicalFingerprintLines(`${'x'.repeat(300_000)}${sdp(LINE)}`)).toBeNull();
    expect(canonicalFingerprintLines(sdp(`a=fingerprinted:sha-256 ${FP}`))).toBeNull();
  });
});

describe('attestation', () => {
  it('data is sender \\n target \\n lines', () => {
    expect(new TextDecoder().decode(fingerprintAttestationData('A', 'B', 'L'))).toBe('A\nB\nL');
  });

  it('A signs for (A,B); B verifies it; the SDP text around the fingerprint does not matter', async () => {
    const ka = await ClavisKey.derive(RAW, ROOM);
    const kb = await ClavisKey.derive(RAW, ROOM);
    const a = createFingerprintAuth(ka, ID_A, ID_B);
    const b = createFingerprintAuth(kb, ID_B, ID_A);
    const tag = await a.sign(sdp(LINE), 'offer');
    expect(await b.verify(sdp(LINE.toLowerCase().replace('sha-256', 'SHA-256'), 'a=ice-ufrag:zzz'), 'offer', tag)).toBe(true);
  });

  it('refuses another fingerprint, another pair, a reflection, another room, another key and a missing tag', async () => {
    const ka = await ClavisKey.derive(RAW, ROOM);
    const a = createFingerprintAuth(ka, ID_A, ID_B);
    const tag = await a.sign(sdp(LINE), 'offer');
    const verifyAs = async (key: ClavisKey, self: string, remote: string, s: string, t: string | undefined) => createFingerprintAuth(key, self, remote).verify(s, 'offer', t);
    expect(await verifyAs(ka, ID_B, ID_A, sdp(LINE), tag)).toBe(true);
    expect(await verifyAs(ka, ID_B, ID_A, sdp(`a=fingerprint:sha-256 ${FP.replace('AA', 'AB')}`), tag)).toBe(false); // other DTLS identity (another generation)
    expect(await verifyAs(ka, ID_A, ID_B, sdp(LINE), tag)).toBe(false); // reflected back to the signer
    expect(await verifyAs(ka, ID_B, 'someone-else', sdp(LINE), tag)).toBe(false); // other pair
    expect(await verifyAs(await ClavisKey.derive(RAW, 'ae-room-2'), ID_B, ID_A, sdp(LINE), tag)).toBe(false); // other room
    expect(await verifyAs(await ClavisKey.derive(OTHER, ROOM), ID_B, ID_A, sdp(LINE), tag)).toBe(false); // other key
    expect(await verifyAs(ka, ID_B, ID_A, sdp(LINE), undefined)).toBe(false); // downgrade
    expect(await verifyAs(ka, ID_B, ID_A, sdp(LINE), '')).toBe(false);
    expect(await verifyAs(ka, ID_B, ID_A, sdp(LINE), `${tag}x`)).toBe(false);
    expect(await verifyAs(ka, ID_B, ID_A, sdp(), tag)).toBe(false); // no fingerprint in the SDP
    expect(await verifyAs(ka, ID_B, ID_A, sdp(LINE, `a=fingerprint:sha-256 ${FP.replace('AA', 'AB')}`), tag)).toBe(false); // two fingerprints
  });

  it('sign throws for a description without a usable fingerprint (nothing is sent)', async () => {
    const a = createFingerprintAuth(await ClavisKey.derive(RAW, ROOM), ID_A, ID_B);
    await expect(a.sign(sdp(), 'offer')).rejects.toThrow('fingerprint');
  });

  it('sign and verify are local WebCrypto calls, far below OP_TIMEOUT_MS', async () => {
    const k = await ClavisKey.derive(RAW, ROOM);
    const a = createFingerprintAuth(k, ID_A, ID_B);
    const b = createFingerprintAuth(k, ID_B, ID_A);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) expect(await b.verify(sdp(LINE), 'offer', await a.sign(sdp(LINE), 'offer'))).toBe(true);
    expect((performance.now() - t0) / 20).toBeLessThan(OP_TIMEOUT_MS / 100);
  });
});

/** WebCrypto settles on real time: alternate a short real wait and a drain of the fake signaling link until quiet. */
async function connectReal(pair: ReturnType<typeof makePair>): Promise<void> {
  await pair.connect();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 4));
    await pair.link.drain();
  }
}

describe('fpAuth end to end with PeerSession (fake PeerConnection)', () => {
  const hooks = async (a: Uint8Array | null, b: Uint8Array | null, roomB = ROOM) => {
    const ka = a === null ? null : await ClavisKey.derive(a, ROOM);
    const kb = b === null ? null : await ClavisKey.derive(b, roomB);
    return (self: 'a' | 'b') => {
      const key = self === 'a' ? ka : kb;
      if (key === null) return {};
      return { fpAuth: createFingerprintAuth(key, self === 'a' ? ID_A : ID_B, self === 'a' ? ID_B : ID_A) };
    };
  };

  it('same key: the offer and the answer verify and the pair connects', async () => {
    const pair = makePair({ extra: await hooks(RAW, RAW) });
    await connectReal(pair);
    expect(pair.a.session.status).toBe('active');
    expect(pair.b.session.status).toBe('active');
    expect(pair.sent(ID_A, 'webrtc.offer')[0]?.payload['fpAuth']).toEqual(expect.any(String));
    expect(pair.sent(ID_B, 'webrtc.answer')[0]?.payload['fpAuth']).toEqual(expect.any(String));
    expect(pair.sent(ID_B, 'webrtc.restart')).toEqual([]);
    expect(pair.a.factory.created[0]?.closeCalls).toBe(0);
  });

  it('another key: refused, the pair is closed and webrtc.restart{fp_mismatch} goes out', async () => {
    const pair = makePair({ extra: await hooks(RAW, OTHER) });
    await connectReal(pair);
    expect(pair.b.session.status).toBe('failed');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'fp_mismatch' });
    expect(pair.a.session.status).toBe('failed');
    expect(pair.b.factory.created[0]?.closeCalls).toBe(1);
    expect(pair.b.events.some((e) => e.type === 'peer.connection' && (e.payload as { ice?: string }).ice === 'failed')).toBe(true);
  });

  it('same key in another room: refused', async () => {
    const pair = makePair({ extra: await hooks(RAW, RAW, 'ae-room-2') });
    await connectReal(pair);
    expect(pair.b.session.status).toBe('failed');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'fp_mismatch' });
  });

  it('a peer with no fpAuth in a room with a clavis is refused (downgrade)', async () => {
    const pair = makePair({ extra: await hooks(null, RAW) });
    await connectReal(pair);
    expect(pair.sent(ID_A, 'webrtc.offer')[0]?.payload['fpAuth']).toBeUndefined();
    expect(pair.b.session.status).toBe('failed');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'fp_mismatch' });
  });

  it('a verification that throws counts as a mismatch (fails closed)', async () => {
    const pair = makePair({
      extra: (self) => (self === 'b' ? { fpAuth: { sign: () => 'x', verify: () => Promise.reject(new Error('boom')) } } : {}),
    });
    await pair.connect();
    expect(pair.b.session.status).toBe('failed');
    expect(pair.sent(ID_B, 'webrtc.restart')[0]?.payload).toEqual({ gen: 1, reason: 'fp_mismatch' });
  });
});
