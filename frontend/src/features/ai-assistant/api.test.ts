import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAIAuthorization } from '../../app/services';
import { AIApiError, AI_PATHS, chatBody, fetchModels, loadProviders, streamChat, streamSummarize, testConnection } from './api';
import type { SSEEvent } from './sseParser';
import { cleanupAI, jsonResponse, PROVIDERS_BODY, resetAI, SSE_DONE, sseDelta, sseResponse, TOKEN, bodyText } from './testing';

beforeEach(() => {
  resetAI();
});
afterEach(() => {
  cleanupAI();
});

const stubFetch = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const fn = vi.fn((url: string, init: RequestInit) => impl(url, init));
  vi.stubGlobal('fetch', fn);
  return fn;
};
const headersOf = (init: RequestInit): Headers => init.headers as Headers;
const collect = async (run: (on: (e: SSEEvent) => void) => Promise<void>): Promise<SSEEvent[]> => {
  const out: SSEEvent[] = [];
  await run((e) => out.push(e));
  return out;
};

describe('chatBody: the request the server receives', () => {
  it('carries only user and assistant turns: the system prompt is the server\'s', () => {
    const body = chatBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0.2, topP: 0.9, maxTokens: 100, provider: 'local', instructions: 'be brief' });
    expect(body).toEqual({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, temperature: 0.2, top_p: 0.9, max_tokens: 100, aedes: { provider: 'local', instructions: 'be brief' } });
    expect(JSON.stringify(body)).not.toContain('"system"');
  });

  it('leaves out the aedes block when there is nothing to say (a custom endpoint without instructions)', () => {
    expect(chatBody({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).toEqual({ model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true });
  });
});

describe('streamChat: transport', () => {
  it('sends the room token and nothing about BYOK for a server provider', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('a'), SSE_DONE])));
    const events = await collect((on) => streamChat({ model: 'm', messages: [{ role: 'user', content: 'q' }] }, { signal: new AbortController().signal }, on));
    expect(events).toEqual([{ type: 'delta', text: 'a' }, { type: 'done' }]);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(AI_PATHS.chat);
    expect(init?.method).toBe('POST');
    expect(headersOf(init ?? {}).get('Authorization')).toBe(TOKEN);
    expect(headersOf(init ?? {}).get('X-Aedes-BYOK-Key')).toBeNull();
    expect(headersOf(init ?? {}).get('X-Aedes-BYOK-Base-URL')).toBeNull();
  });

  it('puts the BYOK key ONLY in the header: never in the URL, the body or the query', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    await streamChat({ model: 'm', messages: [{ role: 'user', content: 'q' }] }, { byok: { baseUrl: 'https://llm.test/v1', key: 'sk-very-secret-1234' }, signal: new AbortController().signal }, () => undefined);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    const h = headersOf(init ?? {});
    expect(h.get('X-Aedes-BYOK-Key')).toBe('sk-very-secret-1234');
    expect(h.get('X-Aedes-BYOK-Base-URL')).toBe('https://llm.test/v1');
    expect(String(url)).not.toContain('secret');
    expect(bodyText(init)).not.toContain('secret');
    expect(bodyText(init)).not.toContain('llm.test');
  });

  it('sends no key header when the endpoint needs none', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    await streamChat({ model: 'm', messages: [{ role: 'user', content: 'q' }] }, { byok: { baseUrl: 'https://llm.test/v1', key: null }, signal: new AbortController().signal }, () => undefined);
    expect(headersOf(fetchFn.mock.calls[0]?.[1] ?? {}).get('X-Aedes-BYOK-Key')).toBeNull();
  });

  it('refuses without a room token, before any request', async () => {
    setAIAuthorization(null);
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([])));
    await expect(streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, () => undefined)).rejects.toMatchObject({ code: 'auth.unauthorized' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reads an answer whose multi-byte characters are cut between network chunks', async () => {
    const bytes = new TextEncoder().encode(sseDelta('perché ☕ 日本') + SSE_DONE);
    stubFetch(() => Promise.resolve(sseResponse(Array.from(bytes, (b) => Uint8Array.of(b)))));
    const events = await collect((on) => streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, on));
    expect(events[0]).toEqual({ type: 'delta', text: 'perché ☕ 日本' });
  });

  it('reports a stream that closes without [DONE] as an error event', async () => {
    stubFetch(() => Promise.resolve(sseResponse([sseDelta('half')])));
    const events = await collect((on) => streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, on));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ai.upstream_unavailable' });
  });

  it('stops quietly when the caller aborts: the fetch gets the signal and no error event follows', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    stubFetch((_url, init) => {
      seen = init.signal ?? undefined;
      return Promise.resolve(sseResponse([sseDelta('x')]));
    });
    const events: SSEEvent[] = [];
    const run = streamChat({ model: 'm', messages: [] }, { signal: controller.signal }, (e) => {
      events.push(e);
      controller.abort();
    });
    await run;
    expect(seen).toBe(controller.signal);
    expect(events).toEqual([{ type: 'delta', text: 'x' }]);
  });

  it('turns a network failure into client.disconnected', async () => {
    stubFetch(() => Promise.reject(new TypeError('network')));
    await expect(streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, () => undefined)).rejects.toMatchObject({ code: 'client.disconnected' });
  });
});

describe('errors of a refused request', () => {
  it('keeps the stable code, the Retry-After hint and the details of a 429', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'rate.limited', message: 'slow', requestId: 'r' }, { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } })));
    const err = await streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, () => undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AIApiError);
    expect(err).toMatchObject({ code: 'rate.limited', status: 429, retryAfterSeconds: 7 });
  });

  it('carries details.reason of a rejected BYOK address and max_input_chars of a too large summary', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'ai.byok_url_rejected', details: { reason: 'private_address' } }, { status: 400 })));
    await expect(testConnection({ probe: 'models', byok: { baseUrl: 'http://10.0.0.1', key: null } })).rejects.toMatchObject({ code: 'ai.byok_url_rejected', reason: 'private_address' });
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'api.payload_too_large', details: { max_input_chars: 1000 } }, { status: 413 })));
    await expect(streamSummarize({ captions: [], chat: [] }, { signal: new AbortController().signal }, () => undefined)).rejects.toMatchObject({ code: 'api.payload_too_large', maxInputChars: 1000 });
  });

  it('falls back on the status when the body is not JSON, and never shows the server text', async () => {
    stubFetch(() => Promise.resolve(new Response('<html>bad gateway sk-leak</html>', { status: 502 })));
    const err = await streamChat({ model: 'm', messages: [] }, { signal: new AbortController().signal }, () => undefined).catch((e: unknown) => e as AIApiError);
    expect(err).toMatchObject({ code: 'internal', status: 502 });
    expect((err as Error).message).not.toContain('leak');
  });

  it('an unknown code from a newer server falls back on the status', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'ai.something_new' }, { status: 503 })));
    await expect(fetchModels('local')).rejects.toMatchObject({ code: 'ai.disabled' });
  });
});

describe('configuration and models', () => {
  it('maps GET /ai/providers to the store shape and drops what is malformed', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ ...PROVIDERS_BODY, providers: [...PROVIDERS_BODY.providers, { id: 7 }, 'x', { id: 'noname' }] })));
    const { config, providers } = await loadProviders();
    expect(providers.map((p) => p.id)).toEqual(['local', 'cloud']);
    expect(providers[0]).toEqual({ id: 'local', name: 'Local Ollama', defaultModel: 'qwen', models: ['qwen', 'llama'], hasServerKey: false, capabilities: ['chat', 'summarize'] });
    expect(config).toMatchObject({ loadState: 'ready', enabled: true, defaultProviderId: 'local', byokPolicy: { enabled: true, allowHttp: false }, features: { allowBroadcast: true, summarize: { enabled: true, presenterOnly: false } } });
  });

  it('is off and closed when the body says nothing', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({})));
    const { config, providers } = await loadProviders();
    expect(providers).toEqual([]);
    expect(config).toMatchObject({ enabled: false, byokPolicy: { enabled: false }, features: { allowBroadcast: false } });
  });

  it('lists the models of a provider with the source and the stale flag; the id is encoded in the path', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(jsonResponse({ provider: 'a/b', source: 'upstream', stale: true, models: [{ id: 'm1' }, { id: 5 }] })));
    expect(await fetchModels('a/b')).toEqual({ models: ['m1'], source: 'upstream', stale: true });
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/v1/ai/providers/a%2Fb/models');
  });

  it('reports the tester\'s ok / error answer', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ ok: true, latency_ms: 182, models: ['a', 'b'] })));
    expect(await testConnection({ probe: 'models', provider: 'local' })).toEqual({ ok: true, latencyMs: 182, models: ['a', 'b'] });
    stubFetch(() => Promise.resolve(jsonResponse({ ok: false, latency_ms: 0, models: [], error: { code: 'ai.upstream_unauthorized' } })));
    expect(await testConnection({ probe: 'models' })).toMatchObject({ ok: false, errorCode: 'ai.upstream_unauthorized' });
  });
});

describe('streamSummarize', () => {
  it('posts the captions and the chat with stream:true and the language', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('## Executive summary'), SSE_DONE])));
    const events = await collect((on) =>
      streamSummarize({ captions: [{ speaker_peer_id: 'p', speaker_name: 'A', text: 'hi', ts: 1 }], chat: [], language: 'it' }, { signal: new AbortController().signal }, on),
    );
    expect(events[0]).toEqual({ type: 'delta', text: '## Executive summary' });
    expect(JSON.parse(bodyText(fetchFn.mock.calls[0]?.[1]))).toEqual({ captions: [{ speaker_peer_id: 'p', speaker_name: 'A', text: 'hi', ts: 1 }], chat: [], stream: true, language: 'it' });
  });
});
