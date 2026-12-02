import { afterEach, describe, expect, it, vi } from 'vitest';

import { SignalingRequestError } from '../core/signaling/ack';
import { aiAuthorization, buildAIBroadcast, getAIBroadcast, setAIAuthorization, setAIBroadcast } from './services';

afterEach(() => {
  setAIAuthorization(null);
  setAIBroadcast(null);
});

type Port = Parameters<typeof buildAIBroadcast>[0]['client'];
const port = (request: (type: string, payload: unknown) => Promise<unknown>): Port => ({ request }) as unknown as Port;

describe('the AI credential', () => {
  it('is inert until the room runtime registers it, is read at each request and can be removed', () => {
    expect(aiAuthorization()).toBeUndefined();
    let token = 'Bearer one';
    setAIAuthorization(() => token);
    expect(aiAuthorization()).toBe('Bearer one');
    token = 'Bearer two'; // refreshed during the visit
    expect(aiAuthorization()).toBe('Bearer two');
    setAIAuthorization(null);
    expect(aiAuthorization()).toBeUndefined();
  });
});

describe('the broadcast commands', () => {
  it('the inert default refuses with client.disconnected', async () => {
    expect(getAIBroadcast().active).toBe(false);
    expect(await getAIBroadcast().request({ prompt: 'q' })).toEqual({ ok: false, code: 'client.disconnected' });
    expect(await getAIBroadcast().cancel('r')).toEqual({ ok: false });
  });

  it('ai.request carries only what was given, and the ack names the request, provider and model', async () => {
    const request = vi.fn(() => Promise.resolve({ kind: 'ack', result: { requestId: 'r1', providerId: 'local', model: 'qwen' } }));
    const api = buildAIBroadcast({ client: port(request) });
    const out = await api.request({ prompt: 'q', providerId: 'local', model: 'qwen', excerpt: [{ peerId: 'p', text: 't', at: 1 }], params: { temperature: 0.5 } });
    expect(out).toEqual({ ok: true, requestId: 'r1', providerId: 'local', model: 'qwen' });
    expect(request).toHaveBeenCalledWith('ai.request', { prompt: 'q', providerId: 'local', model: 'qwen', excerpt: [{ peerId: 'p', text: 't', at: 1 }], params: { temperature: 0.5 } });
    await api.request({ prompt: 'bare', excerpt: [] });
    expect(request).toHaveBeenLastCalledWith('ai.request', { prompt: 'bare' });
  });

  it('an ack without a request id is an internal error, never a made-up stream', async () => {
    const api = buildAIBroadcast({ client: port(() => Promise.resolve({ kind: 'ack', result: { providerId: 'x' } })) });
    expect(await api.request({ prompt: 'q' })).toEqual({ ok: false, code: 'internal' });
    const api2 = buildAIBroadcast({ client: port(() => Promise.resolve({ kind: 'ack', result: undefined })) });
    expect(await api2.request({ prompt: 'q' })).toEqual({ ok: false, code: 'internal' });
  });

  it('keeps the server\'s refusal code and retry hint, and never rejects', async () => {
    const refuse = (e: unknown) => buildAIBroadcast({ client: port(() => Promise.reject(e instanceof Error ? e : new Error('x'))) });
    expect(await refuse(new SignalingRequestError('rate.limited', 'slow', { code: 'rate.limited', message: 'slow', retryAfterMs: 4000 })).request({ prompt: 'q' })).toEqual({ ok: false, code: 'rate.limited', retryAfterMs: 4000 });
    expect(await refuse(new SignalingRequestError('ai.capability_disabled', 'off')).request({ prompt: 'q' })).toEqual({ ok: false, code: 'ai.capability_disabled' });
    expect(await refuse(new Error('boom')).request({ prompt: 'q' })).toEqual({ ok: false, code: 'internal' });
  });

  it('ai.cancel names the request and reports whether it went', async () => {
    const request = vi.fn(() => Promise.resolve({ kind: 'ack', result: {} }));
    expect(await buildAIBroadcast({ client: port(request) }).cancel('r1')).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith('ai.cancel', { requestId: 'r1' });
    expect(await buildAIBroadcast({ client: port(() => Promise.reject(new Error('x'))) }).cancel('r1')).toEqual({ ok: false });
  });
});
