import { describe, expect, it } from 'vitest';

import { isSinkIdSupported, SinkController, type SinkElement } from './sinkId';
import { domError, FakeEventTarget } from './testing/fakes';

const supported = (log: string[], fail?: string): SinkElement => ({
  setSinkId: (id) => {
    log.push(id);
    return fail === undefined ? Promise.resolve() : Promise.reject(domError(fail));
  },
});

describe('SinkController', () => {
  it('applies the sink to every element and to elements added later', async () => {
    const c = new SinkController({ target: new FakeEventTarget() });
    const a: string[] = [];
    const b: string[] = [];
    c.add(supported(a));
    expect(await c.set('spk1')).toBe('applied');
    c.add(supported(b));
    await Promise.resolve();
    expect(a).toEqual(['spk1']);
    expect(b).toEqual(['spk1']);
  });

  it('reports unsupported where setSinkId is missing', async () => {
    const c = new SinkController({ target: new FakeEventTarget() });
    const el: SinkElement = {};
    expect(isSinkIdSupported(el)).toBe(false);
    c.add(el);
    expect(await c.set('x')).toBe('unsupported');
  });

  it('maps rejections', async () => {
    for (const [name, res] of [['NotAllowedError', 'denied'], ['NotFoundError', 'not-found'], ['AbortError', 'failed']] as const) {
      const c = new SinkController({ target: new FakeEventTarget() });
      c.add(supported([], name));
      expect(await c.set('x')).toBe(res);
    }
  });

  it('defers until user activation, then applies; a newer request supersedes; listeners removed', async () => {
    const target = new FakeEventTarget();
    const act = { isActive: false };
    const c = new SinkController({ target, userActivation: act });
    const log: string[] = [];
    c.add(supported(log));
    const first = c.set('a');
    expect(target.count()).toBeGreaterThan(0);
    const second = c.set('b');
    expect(await first).toBe('deferred');
    target.fire('click');
    expect(await second).toBe('applied');
    expect(log).toEqual(['b']);
    expect(target.count()).toBe(0);
  });

  it('dispose resolves a deferred request and removes listeners', async () => {
    const target = new FakeEventTarget();
    const c = new SinkController({ target, userActivation: { isActive: false } });
    c.add(supported([]));
    const p = c.set('a');
    c.dispose();
    expect(await p).toBe('disposed');
    expect(target.count()).toBe(0);
    expect(await c.set('x')).toBe('disposed');
  });
});
