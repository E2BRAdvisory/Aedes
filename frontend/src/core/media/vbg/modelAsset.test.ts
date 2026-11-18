import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MODEL_DIR = path.resolve(import.meta.dirname, '../../../../public/vbg');
const README = path.resolve(import.meta.dirname, '../../../../third_party/vbg/README.md');

describe('self-hosted segmentation model', () => {
  const model = readFileSync(path.join(MODEL_DIR, 'selfie_segmenter.tflite'));
  const readme = readFileSync(README, 'utf8');

  it('matches the SHA-256 and size recorded in the README', () => {
    const sha = /\| SHA-256 \| `([0-9a-f]{64})` \|/.exec(readme)?.[1];
    expect(sha, 'README must record the SHA-256').toBeDefined();
    expect(createHash('sha256').update(model).digest('hex')).toBe(sha);
    const size = /\| Size \| (\d+) bytes \|/.exec(readme)?.[1];
    expect(model.length).toBe(Number(size));
  });

  it('keeps the provenance README out of public/ (so out of dist and the embed)', () => {
    expect(existsSync(path.join(MODEL_DIR, 'README.md'))).toBe(false);
  });

  it('is a TFLite flatbuffer and the README names origin, version and license', () => {
    expect(model.subarray(4, 8).toString('latin1')).toBe('TFL3');
    expect(readme).toContain('https://storage.googleapis.com/mediapipe-models/');
    expect(readme).toContain('NOT verifiable from the file');
    expect(readme).toContain('float16/1');
  });
});
