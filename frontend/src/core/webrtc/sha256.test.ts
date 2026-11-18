import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sha256 } from './sha256';

const ref = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('Sha256', () => {
  it('matches the NIST vectors', () => {
    expect(new Sha256().digestHex()).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(new Sha256().update(enc('abc')).digestHex()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(new Sha256().update(enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).digestHex()).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('is independent of how the input is split (every length around the block and padding boundaries)', () => {
    for (let n = 0; n <= 200; n++) {
      const data = randomBytes(n);
      const h = new Sha256();
      let o = 0;
      while (o < n) {
        const step = 1 + ((o * 7 + n) % 70);
        h.update(data.subarray(o, o + step));
        o += step;
      }
      expect(h.digestHex()).toBe(ref(data));
      expect(h.bytes).toBe(n);
    }
  });

  it('hashes 1 MiB in uneven chunks like the engine does', () => {
    const data = randomBytes(1 << 20);
    const h = new Sha256();
    for (let o = 0; o < data.length; o += 65512) h.update(data.subarray(o, o + 65512));
    expect(h.digestHex()).toBe(ref(data));
  });

  it('encodes the high word of the bit length past 512 MiB (reused blocks, no big allocation)', () => {
    const block = randomBytes(1 << 20);
    const h = new Sha256();
    const r = createHash('sha256');
    for (let i = 0; i < 520; i++) {
      h.update(block);
      r.update(block);
    }
    h.update(enc('tail'));
    r.update(enc('tail'));
    expect(h.bytes).toBe(520 * (1 << 20) + 4);
    expect(h.digestHex()).toBe(r.digest('hex'));
  }, 120_000);

  it('refuses reuse after the digest', () => {
    const h = new Sha256();
    h.digestHex();
    expect(() => h.update(enc('x'))).toThrow();
    expect(() => h.digestHex()).toThrow();
  });
});
