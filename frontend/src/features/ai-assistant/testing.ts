/** Test helpers of the assistant suites (not imported by production code). */
import { vi } from 'vitest';

import { setAIAuthorization, setAIBroadcast, type AIBroadcastApi } from '../../app/services';
import { aiStore, INITIAL_AI_CONFIG, INITIAL_AI_CONSENT, INITIAL_SUMMARY_JOB } from '../../store/aiStore';
import { chatStore } from '../../store/chatStore';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';

/** The text body of a recorded `fetch` call ('' when there is none). */
export const bodyText = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '');

export const TOKEN = 'Bearer room-token';

/** An event-stream response whose body arrives in the given pieces (strings are UTF-8 encoded, byte arrays go as they are). */
export function sseResponse(pieces: (string | Uint8Array)[], init: ResponseInit = {}): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = pieces[i++];
      if (piece === undefined) controller.close();
      else controller.enqueue(typeof piece === 'string' ? enc.encode(piece) : piece);
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' }, ...init });
}

export const sseFrame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
export const sseDelta = (content: string): string => sseFrame({ choices: [{ delta: { content }, finish_reason: null }] });
export const SSE_DONE = 'data: [DONE]\n\n';

export const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });

export const PROVIDERS_BODY = {
  enabled: true,
  default_provider: 'local',
  byok: { enabled: true, allow_http: false, allowed_base_url_patterns: [] },
  features: { chat: { enabled: true, allow_broadcast: true }, translation: { enabled: true, max_chars: 2000, languages: [] }, transcribe: { enabled: false, segment_seconds: 3 }, summarize: { enabled: true, presenter_only: false } },
  providers: [
    { id: 'local', name: 'Local Ollama', default_model: 'qwen', models: ['qwen', 'llama'], has_server_key: false, capabilities: ['chat', 'summarize'] },
    { id: 'cloud', name: 'Cloud', default_model: 'big', models: ['big'], has_server_key: true, capabilities: ['chat'] },
  ],
};

/** A fresh assistant state: ready config, two providers, the room policy of a server that allows broadcast, a token for the REST routes. */
export function resetAI(over: { ready?: boolean } = {}): void {
  aiStore.getState().forgetByok(); // the key lives in the store's closure, not in its state
  for (const h of Object.values(aiStore.getState().activeRequests)) if (h !== 'ws') h.abort();
  aiStore.setState({
    providers: [
      { id: 'local', name: 'Local Ollama', defaultModel: 'qwen', models: ['qwen', 'llama'], hasServerKey: false, capabilities: ['chat', 'summarize'] },
      { id: 'cloud', name: 'Cloud', defaultModel: 'big', models: ['big'], hasServerKey: true, capabilities: ['chat'] },
    ],
    selected: { providerId: null, model: null },
    byok: null,
    hasByokKey: false,
    byokKeyHint: null,
    byokRemembered: false,
    source: 'server',
    params: { temperature: 0.7, topP: 1, maxTokens: 1024 },
    meetingInstructions: '',
    modelsByProvider: {},
    test: { status: 'idle' },
    thread: [],
    streams: {},
    summary: null,
    summaryJob: INITIAL_SUMMARY_JOB,
    activeRequests: {},
    mode: 'private',
    consent: { ...INITIAL_AI_CONSENT },
    policy: { enabled: true, broadcastAllowed: true, broadcastProviders: [{ id: 'local', name: 'Local Ollama', defaultModel: 'qwen', models: ['qwen', 'llama'] }], privateAllowed: true, byokAllowed: true },
    config: over.ready === false ? INITIAL_AI_CONFIG : { ...INITIAL_AI_CONFIG, loadState: 'ready', enabled: true, defaultProviderId: 'local', byokPolicy: { enabled: true, allowHttp: false, allowedBaseUrlPatterns: [] }, features: { allowBroadcast: true, summarize: { enabled: true, presenterOnly: false } } },
  });
  chatStore.getState().reset();
  collabStore.getState().resetCaptions();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: 'me', role: 'host' });
  setAIAuthorization(() => TOKEN);
  setAIBroadcast(null);
}

export function cleanupAI(): void {
  setAIAuthorization(null);
  setAIBroadcast(null);
  vi.unstubAllGlobals();
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export function fakeBroadcast(result: Awaited<ReturnType<AIBroadcastApi['request']>> = { ok: true, requestId: 'req-1', providerId: 'local', model: 'qwen' }): Mutable<AIBroadcastApi> & { requests: unknown[]; cancels: string[] } {
  const requests: unknown[] = [];
  const cancels: string[] = [];
  const api = {
    active: true,
    requests,
    cancels,
    request: (input: Parameters<AIBroadcastApi['request']>[0]) => {
      requests.push(input);
      return Promise.resolve(result);
    },
    cancel: (id: string) => {
      cancels.push(id);
      return Promise.resolve({ ok: true });
    },
  };
  setAIBroadcast(api);
  return api;
}
