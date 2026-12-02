import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { aiStore } from '../../store/aiStore';
import { chatStore, type ChatMessage } from '../../store/chatStore';
import { collabStore } from '../../store/collabStore';
import { askAI, buildExcerpt, buildSummaryInput, cancelAI, cancelSummary, loadAIConfig, parseAITrigger, resolveBroadcastTarget, resolveTarget, runConnectionTest, summarizeMeeting, SUMMARY_REQUEST_ID } from './runner';
import { cleanupAI, fakeBroadcast, jsonResponse, PROVIDERS_BODY, resetAI, SSE_DONE, sseDelta, sseFrame, sseResponse, bodyText } from './testing';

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
const bodyOf = (fn: ReturnType<typeof stubFetch>, call = 0): Record<string, unknown> => JSON.parse(bodyText(fn.mock.calls[call]?.[1])) as Record<string, unknown>;
const thread = () => aiStore.getState().thread;

describe('parseAITrigger', () => {
  it('takes @ai and /ai in any case, with the question after it', () => {
    expect(parseAITrigger('@ai what is ICE?')).toBe('what is ICE?');
    expect(parseAITrigger('  @AI   hello  ')).toBe('hello');
    expect(parseAITrigger('/ai first\nsecond')).toBe('first\nsecond');
    expect(parseAITrigger('@ai')).toBe('');
  });

  it('leaves a person and any other text alone', () => {
    expect(parseAITrigger('@aizen is late')).toBeNull();
    expect(parseAITrigger('ask @ai later')).toBeNull();
    expect(parseAITrigger('/airplane mode')).toBeNull();
    expect(parseAITrigger('hello')).toBeNull();
  });
});

describe('askAI: private (REST SSE)', () => {
  it('streams the answer into the thread and sends the selected provider, its model, the parameters and the instructions', async () => {
    aiStore.getState().select('cloud', 'big');
    aiStore.getState().setMeetingInstructions('Answer in Italian');
    aiStore.getState().setParams({ temperature: 0.2, topP: 0.8, maxTokens: 256 });
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('Cia'), sseDelta('o'), sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }), SSE_DONE])));
    const out = await askAI('  hi there  ');
    expect(out).toMatchObject({ ok: true, mode: 'private' });
    expect(thread().map((m) => [m.role, m.content, m.status])).toEqual([
      ['user', 'hi there', 'done'],
      ['assistant', 'Ciao', 'done'],
    ]);
    expect(thread()[1]).toMatchObject({ providerName: 'Cloud', model: 'big', source: 'server' });
    expect(bodyOf(fetchFn)).toEqual({
      model: 'big',
      messages: [{ role: 'user', content: 'hi there' }],
      stream: true,
      temperature: 0.2,
      top_p: 0.8,
      max_tokens: 256,
      aedes: { provider: 'cloud', instructions: 'Answer in Italian' },
    });
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('uses the default provider and its default model when nothing was chosen', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    await askAI('q');
    expect(bodyOf(fetchFn)).toMatchObject({ model: 'qwen', aedes: { provider: 'local' } });
  });

  it('sends the earlier finished turns as history, and never a failed or empty one', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('A1'), SSE_DONE])));
    await askAI('Q1');
    aiStore.getState().addThreadMessage({ id: 'bad', role: 'assistant', content: 'partial', status: 'error', createdAt: 1 });
    stubFetch(() => Promise.resolve(sseResponse([sseDelta('A2'), SSE_DONE])));
    const second = vi.mocked(globalThis.fetch);
    await askAI('Q2');
    const messages = (JSON.parse(bodyText(second.mock.calls[0]?.[1])) as { messages: { role: string; content: string }[] }).messages;
    expect(messages).toEqual([
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2' },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('refuses an empty or an over-long question and a disabled assistant before any request', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    expect(await askAI('   ')).toEqual({ ok: false, code: 'empty' });
    expect(await askAI('x'.repeat(8001))).toEqual({ ok: false, code: 'too_long' });
    aiStore.setState({ policy: null });
    aiStore.getState().setConfig({ enabled: false });
    expect(await askAI('q')).toEqual({ ok: false, code: 'disabled' });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(thread()).toEqual([]);
  });

  it('says so when there is no provider to ask', async () => {
    aiStore.setState({ providers: [] });
    stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    expect(await askAI('q')).toEqual({ ok: false, code: 'no_provider' });
  });

  it('does not start a second private answer while one is streaming', async () => {
    let release: () => void = () => undefined;
    stubFetch(() => new Promise<Response>((resolve) => { release = () => { resolve(sseResponse([SSE_DONE])); }; }));
    const first = askAI('one');
    await vi.waitFor(() => { expect(aiStore.getState().activeRequests).not.toEqual({}); });
    expect(await askAI('two')).toEqual({ ok: false, code: 'busy' });
    release();
    await first;
    expect(thread().filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('shows an error frame in the bubble and keeps the partial text', async () => {
    stubFetch(() => Promise.resolve(sseResponse([sseDelta('par'), sseFrame({ error: { code: 'ai.upstream_timeout', message: 'slow' } })])));
    const out = await askAI('q');
    expect(out).toMatchObject({ ok: false, code: 'ai.upstream_timeout', shown: true });
    expect(thread()[1]).toMatchObject({ status: 'error', content: 'par', errorCode: 'ai.upstream_timeout' });
  });

  it('a 429 carries the retry hint, a refused request leaves an error bubble', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'rate.limited' }, { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '12' } })));
    const out = await askAI('q');
    expect(out).toMatchObject({ ok: false, code: 'rate.limited', retryAfterSeconds: 12, shown: true });
    expect(thread()[1]).toMatchObject({ status: 'error', errorCode: 'rate.limited', retryAfterSeconds: 12 });
  });

  it('a stream cut before [DONE] is an error, never a finished answer', async () => {
    stubFetch(() => Promise.resolve(sseResponse([sseDelta('half')])));
    await askAI('q');
    expect(thread()[1]).toMatchObject({ status: 'error', content: 'half', errorCode: 'ai.upstream_unavailable' });
  });

  it('cancel aborts the fetch: the bubble is stopped, the request released, nothing more is appended', async () => {
    let signal: AbortSignal | undefined;
    stubFetch((_u, init) => {
      signal = init.signal ?? undefined;
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          n++;
          if (n === 1) {
            c.enqueue(new TextEncoder().encode(sseDelta('one')));
            return undefined;
          }
          return new Promise<void>(() => undefined); // the server goes quiet
        },
        cancel() {
          /* cancelled by the reader */
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    });
    const asking = askAI('q');
    await vi.waitFor(() => { expect(thread()[1]?.content).toBe('one'); });
    const id = thread()[1]?.id ?? '';
    cancelAI(id);
    await asking;
    expect(signal?.aborted).toBe(true);
    expect(thread()[1]).toMatchObject({ status: 'cancelled', content: 'one' });
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('leaving the room aborts a stream still running: no answer lands in the next room', async () => {
    let signal: AbortSignal | undefined;
    stubFetch((_u, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    });
    void askAI('q');
    await vi.waitFor(() => { expect(aiStore.getState().activeRequests).not.toEqual({}); });
    aiStore.getState().resetRoom();
    expect(signal?.aborted).toBe(true);
    expect(thread()).toEqual([]);
    expect(aiStore.getState().activeRequests).toEqual({});
  });
});

describe('askAI: custom endpoint (BYOK)', () => {
  const setCustom = (): void => {
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'my-model', temperature: 0.5 });
    aiStore.getState().setByokKey('sk-byok-1234567890', false);
    aiStore.getState().setSource('custom');
  };

  it('goes with the two BYOK headers, the endpoint\'s model and no aedes.provider', async () => {
    setCustom();
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('ok'), SSE_DONE])));
    await askAI('q');
    const init = fetchFn.mock.calls[0]?.[1];
    const h = init?.headers as Headers;
    expect(h.get('X-Aedes-BYOK-Base-URL')).toBe('https://llm.test/v1');
    expect(h.get('X-Aedes-BYOK-Key')).toBe('sk-byok-1234567890');
    expect(bodyOf(fetchFn)).toMatchObject({ model: 'my-model' });
    expect(bodyOf(fetchFn)['aedes']).toBeUndefined();
    expect(thread()[1]).toMatchObject({ source: 'custom' });
    expect(JSON.stringify(aiStore.getState().thread)).not.toContain('sk-byok');
  });

  it('works without a key (an endpoint that needs none) and says so when no endpoint is set up', async () => {
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.5 });
    aiStore.getState().setSource('custom');
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    await askAI('q');
    expect((fetchFn.mock.calls[0]?.[1]?.headers as Headers).get('X-Aedes-BYOK-Key')).toBeNull();
    aiStore.getState().forgetByok();
    aiStore.getState().setSource('custom');
    expect(await askAI('q')).toEqual({ ok: false, code: 'no_endpoint' });
  });

  it('is refused when the operator turned BYOK off', () => {
    setCustom();
    aiStore.getState().setConfig({ byokPolicy: { enabled: false, allowHttp: false, allowedBaseUrlPatterns: [] } });
    expect(resolveTarget()).toBe('no_endpoint');
  });
});

describe('askAI: broadcast to the room (ai.request)', () => {
  const room = (): void => {
    aiStore.getState().grantConsent('broadcast');
    aiStore.getState().setMode('broadcast');
  };

  it('needs the one-click confirmation of the room first', async () => {
    const api = fakeBroadcast();
    expect(await askAI('q', { mode: 'broadcast' })).toEqual({ ok: false, code: 'consent_required' });
    expect(api.requests).toEqual([]);
  });

  it('sends the policy provider and model over the socket, opens the bubble from the acknowledgement and registers the request', async () => {
    const api = fakeBroadcast();
    room();
    const out = await askAI('what is TURN?');
    expect(out).toEqual({ ok: true, mode: 'broadcast', id: 'req-1' });
    expect(api.requests).toEqual([{ prompt: 'what is TURN?', providerId: 'local', model: 'qwen', params: { temperature: 0.7, maxTokens: 1024 } }]);
    expect(aiStore.getState().streams['req-1']).toMatchObject({ status: 'streaming', requestedBy: 'me', providerName: 'Local Ollama', prompt: 'what is TURN?' });
    expect(aiStore.getState().activeRequests).toEqual({ 'req-1': 'ws' });
  });

  it('chunks are ordered by seq, a duplicate is ignored and ai.done overwrites the partial text and releases the request', async () => {
    fakeBroadcast();
    room();
    await askAI('q');
    const s = aiStore.getState();
    s.appendChunk({ requestId: 'req-1', seq: 0, delta: 'He', requestedBy: 'me', requesterName: 'Me', providerName: 'Local Ollama', model: 'qwen', prompt: 'q' });
    s.appendChunk({ requestId: 'req-1', seq: 0, delta: 'He', requestedBy: 'me' });
    s.appendChunk({ requestId: 'req-1', seq: 1, delta: 'llo', requestedBy: 'me' });
    expect(aiStore.getState().streams['req-1']?.text).toBe('Hello');
    aiStore.getState().finish('req-1', 'Hello, world', 'stop', { requestedBy: 'me' });
    expect(aiStore.getState().streams['req-1']).toMatchObject({ text: 'Hello, world', status: 'done' });
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('chunks that arrive before the acknowledgement are not lost, and the bubble keeps its text', async () => {
    const api = fakeBroadcast();
    const answer = api.request.bind(api);
    api.request = async (input) => {
      const result = await answer(input);
      // the frame of the first chunk overtakes the acknowledgement on the wire
      aiStore.getState().appendChunk({ requestId: 'req-1', seq: 0, delta: 'early', requestedBy: 'me' });
      return result;
    };
    room();
    await askAI('q');
    expect(aiStore.getState().streams['req-1']).toMatchObject({ text: 'early', prompt: 'q' });
  });

  it('a second click while the first request waits for its acknowledgement does not start a second run', async () => {
    const api = fakeBroadcast();
    let release: () => void = () => undefined;
    const original = api.request.bind(api);
    api.request = (input) => new Promise((resolve) => { release = () => { void original(input).then(resolve); }; });
    room();
    const first = askAI('one');
    expect(await askAI('two')).toEqual({ ok: false, code: 'busy' });
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(api.requests).toHaveLength(1);
  });

  it('one run per room: refuses while any room answer is streaming', async () => {
    const api = fakeBroadcast();
    room();
    aiStore.getState().appendChunk({ requestId: 'other', seq: 0, delta: 'x', requestedBy: 'p2' });
    expect(await askAI('q')).toEqual({ ok: false, code: 'busy' });
    expect(api.requests).toEqual([]);
  });

  it('never goes over the socket with a custom endpoint, and not when the policy forbids a broadcast', async () => {
    const api = fakeBroadcast();
    room();
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 1 });
    aiStore.getState().setSource('custom');
    expect(await askAI('q')).toEqual({ ok: false, code: 'ai.byok_disabled' });
    aiStore.getState().setSource('server');
    aiStore.setState({ policy: { enabled: true, broadcastAllowed: false, broadcastProviders: [], privateAllowed: true, byokAllowed: true } });
    expect(await askAI('q')).toEqual({ ok: false, code: 'ai.capability_disabled' });
    expect(api.requests).toEqual([]);
  });

  it('gives the server\'s refusal back with its retry hint', async () => {
    fakeBroadcast({ ok: false, code: 'rate.limited', retryAfterMs: 4200 });
    room();
    expect(await askAI('q')).toEqual({ ok: false, code: 'rate.limited', retryAfterSeconds: 5 });
    expect(aiStore.getState().streams).toEqual({});
  });

  it('attaches the excerpt only after its own consent, and only room text lines', async () => {
    const api = fakeBroadcast();
    room();
    const msg = (id: string, over: Partial<ChatMessage>): ChatMessage => ({ id, conversation: 'all', from: 'p1', kind: 'text', text: 'hello ' + id, ts: 10, editedTs: null, deleted: false, reactions: {}, ...over });
    for (const m of [msg('a', {}), msg('b', { conversation: 'p9', to: 'me' }), msg('c', { deleted: true }), msg('d', { kind: 'gif', text: 'gif' }), msg('e', { from: 'p2', ts: 20 })]) chatStore.getState().addMessage(m);
    expect(await askAI('q', { excerpt: true })).toEqual({ ok: false, code: 'consent_required' });
    aiStore.getState().grantConsent('excerpts');
    await askAI('q', { excerpt: true });
    expect((api.requests[0] as { excerpt: unknown }).excerpt).toEqual([
      { peerId: 'p1', text: 'hello a', at: 10 },
      { peerId: 'p2', text: 'hello e', at: 20 },
    ]);
  });

  it('cancel sends ai.cancel for an own request and for somebody else\'s streaming answer', async () => {
    const api = fakeBroadcast();
    room();
    await askAI('q');
    cancelAI('req-1');
    aiStore.getState().appendChunk({ requestId: 'theirs', seq: 0, delta: 'x', requestedBy: 'p2' });
    cancelAI('theirs');
    cancelAI('unknown');
    expect(api.cancels).toEqual(['req-1', 'theirs']);
  });

  it('resolves the broadcast provider from the room policy only', () => {
    aiStore.getState().select('cloud', 'big'); // the user's private choice is not offered to the room
    expect(resolveBroadcastTarget()).toEqual({ providerId: 'local', model: 'qwen', name: 'Local Ollama' });
    aiStore.getState().select('local', 'llama');
    expect(resolveBroadcastTarget()).toMatchObject({ providerId: 'local', model: 'llama' });
  });
});

describe('buildExcerpt', () => {
  it('keeps at most 20 lines and 16 KiB, newest last, each line cut at 2000 characters', () => {
    for (let i = 0; i < 40; i++) chatStore.getState().addMessage({ id: 'm' + String(i), conversation: 'all', from: 'p', kind: 'text', text: 'x'.repeat(3000), ts: i, editedTs: null, deleted: false, reactions: {} });
    const lines = buildExcerpt();
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.text.length === 2000)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(lines)).length).toBeLessThan(17 * 1024 + 20 * 100);
    expect(lines.at(-1)?.at).toBe(39);
  });
});

describe('summary', () => {
  const caption = (peerId: string, text: string, over: Partial<{ final: boolean; name: string; at: number }> = {}): void => {
    collabStore.getState().addCaption({ peerId, text, final: over.final ?? true, lang: null, at: over.at ?? 1, ...(over.name !== undefined ? { name: over.name } : {}) });
  };

  it('asks for the one-click consent first, and has nothing to say without captions', async () => {
    stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    expect(await summarizeMeeting({ language: 'en', includeChat: true })).toEqual({ ok: false, code: 'consent_required' });
    aiStore.getState().grantConsent('summary');
    expect(await summarizeMeeting({ language: 'en', includeChat: true })).toEqual({ ok: false, code: 'nothing_to_summarize' });
  });

  it('sends the final captions (not the interim ones) with the speaker, streams the Markdown into the job and releases the request', async () => {
    aiStore.getState().grantConsent('summary');
    caption('p1', 'we ship friday', { name: 'Ada', at: 5 });
    caption('p2', 'interim wor', { final: false });
    const fetchFn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('## Executive summary\n'), sseDelta('Ship on Friday.'), SSE_DONE])));
    const out = await summarizeMeeting({ language: 'it', includeChat: false, title: 'Weekly' });
    expect(out).toEqual({ ok: true });
    expect(bodyOf(fetchFn)).toEqual({
      captions: [{ speaker_peer_id: 'p1', speaker_name: 'Ada', text: 'we ship friday', ts: 5 }],
      chat: [],
      stream: true,
      language: 'it',
      title: 'Weekly',
      provider: 'local',
      model: 'qwen',
    });
    expect(aiStore.getState().summaryJob).toMatchObject({ status: 'done', text: '## Executive summary\nShip on Friday.' });
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('includes the room chat only when asked', () => {
    caption('p1', 'a caption');
    chatStore.getState().addMessage({ id: 'c1', conversation: 'all', from: 'p2', fromName: 'Bo', kind: 'text', text: 'a chat line', ts: 9, editedTs: null, deleted: false, reactions: {} });
    expect(buildSummaryInput({ includeChat: false }).chat).toEqual([]);
    expect(buildSummaryInput({ includeChat: true }).chat).toEqual([{ peer_id: 'p2', name: 'Bo', text: 'a chat line', ts: 9 }]);
  });

  it('keeps the newest captions when the input is over the bound', () => {
    for (let i = 0; i < 30; i++) caption('p', 'y'.repeat(10_000), { at: i });
    const { captions } = buildSummaryInput({ includeChat: false });
    expect(captions.length).toBe(20);
    expect(captions.at(-1)?.ts).toBe(29);
  });

  it('a too-large summary keeps the limit the server named; a stop leaves a stopped job', async () => {
    aiStore.getState().grantConsent('summary');
    caption('p1', 'text');
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'api.payload_too_large', details: { max_input_chars: 500 } }, { status: 413 })));
    expect(await summarizeMeeting({ language: 'en', includeChat: false })).toEqual({ ok: false, code: 'api.payload_too_large' });
    expect(aiStore.getState().summaryJob).toMatchObject({ status: 'error', errorCode: 'api.payload_too_large', maxInputChars: 500 });

    stubFetch((_u, init) => new Promise<Response>((_resolve, reject) => { init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); }); }));
    const running = summarizeMeeting({ language: 'en', includeChat: false });
    await vi.waitFor(() => { expect(aiStore.getState().activeRequests[SUMMARY_REQUEST_ID]).toBeDefined(); });
    cancelSummary();
    await running;
    expect(aiStore.getState().summaryJob.status).toBe('cancelled');
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('leaving the room aborts a summary in flight and clears it', async () => {
    aiStore.getState().grantConsent('summary');
    caption('p1', 'text');
    let signal: AbortSignal | undefined;
    stubFetch((_u, init) => { signal = init.signal ?? undefined; return new Promise<Response>(() => undefined); });
    void summarizeMeeting({ language: 'en', includeChat: false });
    await vi.waitFor(() => { expect(signal).toBeDefined(); });
    aiStore.getState().resetRoom();
    expect(signal?.aborted).toBe(true);
    expect(aiStore.getState().summaryJob.status).toBe('idle');
  });
});

describe('loadAIConfig and the connection test', () => {
  it('loads once at a time, fills providers and config; a 503 ai.disabled is a state, other failures are errors', async () => {
    resetAI({ ready: false });
    aiStore.setState({ providers: [] });
    const fetchFn = stubFetch(() => Promise.resolve(jsonResponse(PROVIDERS_BODY)));
    await Promise.all([loadAIConfig(), loadAIConfig()]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(aiStore.getState().config).toMatchObject({ loadState: 'ready', enabled: true });
    expect(aiStore.getState().providers.map((p) => p.id)).toEqual(['local', 'cloud']);
    await loadAIConfig(); // ready: no new request
    expect(fetchFn).toHaveBeenCalledTimes(1);

    stubFetch(() => Promise.resolve(jsonResponse({ code: 'ai.disabled' }, { status: 503 })));
    await loadAIConfig(true);
    expect(aiStore.getState().config).toMatchObject({ loadState: 'ready', enabled: false, errorCode: null });

    stubFetch(() => Promise.resolve(jsonResponse({ code: 'ai.capability_disabled' }, { status: 503 })));
    await loadAIConfig(true);
    expect(aiStore.getState().config).toMatchObject({ loadState: 'ready', enabled: false, errorCode: null });

    stubFetch(() => Promise.resolve(jsonResponse({ code: 'internal' }, { status: 500 })));
    await loadAIConfig(true);
    expect(aiStore.getState().config).toMatchObject({ loadState: 'error', errorCode: 'internal' });
  });

  it('the tester stores latency and models of the typed endpoint, and maps a refused address', async () => {
    const fetchFn = stubFetch(() => Promise.resolve(jsonResponse({ ok: true, latency_ms: 182, models: ['a', 'b'] })));
    await runConnectionTest({ byok: { baseUrl: 'https://llm.test/v1', key: 'sk-typed-1234567890' } });
    expect(aiStore.getState().test).toMatchObject({ status: 'ok', latencyMs: 182, models: ['a', 'b'] });
    expect(aiStore.getState().modelsByProvider['custom']).toMatchObject({ models: ['a', 'b'], source: 'upstream' });
    expect((fetchFn.mock.calls[0]?.[1]?.headers as Headers).get('X-Aedes-BYOK-Key')).toBe('sk-typed-1234567890');
    expect(JSON.stringify(aiStore.getState())).not.toContain('sk-typed');

    stubFetch(() => Promise.resolve(jsonResponse({ code: 'ai.byok_url_rejected', details: { reason: 'private_address' } }, { status: 400 })));
    await runConnectionTest({ byok: { baseUrl: 'http://169.254.169.254', key: null } });
    expect(aiStore.getState().test).toMatchObject({ status: 'error', errorCode: 'ai.byok_url_rejected', reason: 'private_address' });
  });
});
