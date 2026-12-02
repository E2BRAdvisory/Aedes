/**
 * REST client of the AI gateway ([03] 4). `fetch` + `ReadableStream` for the SSE routes; every call carries the room's api token
 * (`Authorization: Bearer`, read at the moment of the request: it is refreshed during the visit) and, for a custom endpoint, the two
 * `X-Aedes-BYOK-*` headers. The BYOK key goes ONLY in those headers, to the Aedes server: never in a URL, a body, a log line or the store state.
 * Plain TypeScript: no React.
 */
import { aiAuthorization } from '../../app/services';
import type { AIProviderInfo } from '../../core/events/EventBus';
import { ERROR_CODES, type ErrorCode } from '../../core/signaling/protocol.gen';
import type { AIConfig } from '../../store/aiStore';
import { SSE_BAD_FRAME, SSEParser, type SSEEvent } from './sseParser';

export const AI_PATHS = {
  providers: '/api/v1/ai/providers',
  models: (providerId: string): string => `/api/v1/ai/providers/${encodeURIComponent(providerId)}/models`,
  chat: '/api/v1/ai/chat/completions',
  test: '/api/v1/ai/test',
  summarize: '/api/v1/ai/summarize',
} as const;

export const HEADER_BYOK_BASE_URL = 'X-Aedes-BYOK-Base-URL';
export const HEADER_BYOK_KEY = 'X-Aedes-BYOK-Key';
/** The providerId that names the caller's own endpoint (`GET .../providers/custom/models`, `aedes.provider`). */
export const CUSTOM_PROVIDER_ID = 'custom';

/** A custom endpoint for one call. `key` may be empty (Ollama, LM Studio): then no key header is sent. */
export interface ByokCredentials {
  baseUrl: string;
  key: string | null;
}

export class AIApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  /** `Retry-After` (seconds) of a 429 / 503. */
  readonly retryAfterSeconds: number | undefined;
  /** `details.reason` (`private_address`, ...). */
  readonly reason: string | undefined;
  readonly maxInputChars: number | undefined;
  constructor(code: ErrorCode, status: number, extra: { retryAfterSeconds?: number | undefined; reason?: string | undefined; maxInputChars?: number | undefined } = {}) {
    super(code); // the message is the stable code: nothing a user typed, nothing the server said
    this.name = 'AIApiError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = extra.retryAfterSeconds;
    this.reason = extra.reason;
    this.maxInputChars = extra.maxInputChars;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isErrorCode = (v: unknown): v is ErrorCode => typeof v === 'string' && (ERROR_CODES as readonly string[]).includes(v);

function codeOfStatus(status: number): ErrorCode {
  if (status === 401) return 'auth.unauthorized';
  if (status === 403) return 'room.not_joined';
  if (status === 429) return 'rate.limited';
  if (status === 503) return 'ai.disabled';
  return status >= 500 ? 'internal' : 'api.bad_request';
}

/** The failure of a response that is not 2xx: the flat `{code, message, details, requestId}` body, or the status when it is not one. */
export async function errorOfResponse(res: Response): Promise<AIApiError> {
  let code = codeOfStatus(res.status);
  let reason: string | undefined;
  let maxInputChars: number | undefined;
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      if (isErrorCode(body['code'])) code = body['code'];
      const d = body['details'];
      if (isRecord(d)) {
        if (typeof d['reason'] === 'string') reason = d['reason'];
        const m = d['max_input_chars'];
        if (typeof m === 'number') maxInputChars = m;
        else if (typeof m === 'string' && /^\d+$/.test(m)) maxInputChars = Number(m);
      }
    }
  } catch {
    /* not JSON: the status says it */
  }
  const header = Number(res.headers.get('Retry-After'));
  return new AIApiError(code, res.status, { retryAfterSeconds: Number.isFinite(header) && header > 0 ? Math.ceil(header) : undefined, reason, maxInputChars });
}

function headersFor(json: boolean, byok?: ByokCredentials | null): Headers {
  const authorization = aiAuthorization();
  const h = new Headers();
  if (authorization !== undefined) h.set('Authorization', authorization);
  if (json) h.set('Content-Type', 'application/json');
  if (byok) {
    h.set(HEADER_BYOK_BASE_URL, byok.baseUrl);
    if (byok.key !== null && byok.key !== '') h.set(HEADER_BYOK_KEY, byok.key);
  }
  return h;
}

async function call(path: string, init: { method: 'GET' | 'POST'; body?: unknown; byok?: ByokCredentials | null | undefined; signal?: AbortSignal | undefined; accept?: string }): Promise<Response> {
  if (aiAuthorization() === undefined) throw new AIApiError('auth.unauthorized', 401);
  const headers = headersFor(init.body !== undefined, init.byok);
  if (init.accept) headers.set('Accept', init.accept);
  let res: Response;
  try {
    res = await globalThis.fetch(path, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (e) {
    if (init.signal?.aborted) throw e; // the caller cancelled: it knows
    throw new AIApiError('client.disconnected', 0);
  }
  if (!res.ok) throw await errorOfResponse(res);
  return res;
}

// ---- configuration and models ------------------------------------------------------------------------------------------------

export interface LoadedConfig {
  config: Partial<AIConfig>;
  providers: AIProviderInfo[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** `GET /api/v1/ai/providers`. Unknown or malformed parts fall back to the safe side (off, empty). */
export async function loadProviders(signal?: AbortSignal): Promise<LoadedConfig> {
  const res = await call(AI_PATHS.providers, { method: 'GET', signal });
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body)) throw new AIApiError(SSE_BAD_FRAME, res.status);
  const byok = isRecord(body['byok']) ? body['byok'] : {};
  const features = isRecord(body['features']) ? body['features'] : {};
  const chat = isRecord(features['chat']) ? features['chat'] : {};
  const sum = isRecord(features['summarize']) ? features['summarize'] : {};
  const providers: AIProviderInfo[] = [];
  for (const p of Array.isArray(body['providers']) ? (body['providers'] as unknown[]) : []) {
    if (!isRecord(p) || typeof p['id'] !== 'string' || typeof p['name'] !== 'string') continue;
    providers.push({
      id: p['id'],
      name: p['name'],
      defaultModel: typeof p['default_model'] === 'string' ? p['default_model'] : '',
      models: strings(p['models']),
      hasServerKey: p['has_server_key'] === true,
      capabilities: strings(p['capabilities']),
    });
  }
  return {
    providers,
    config: {
      loadState: 'ready',
      errorCode: null,
      enabled: body['enabled'] === true,
      defaultProviderId: typeof body['default_provider'] === 'string' ? body['default_provider'] : null,
      byokPolicy: { enabled: byok['enabled'] === true, allowHttp: byok['allow_http'] === true, allowedBaseUrlPatterns: strings(byok['allowed_base_url_patterns']) },
      features: {
        allowBroadcast: chat['allow_broadcast'] === true,
        summarize: { enabled: sum['enabled'] === true, presenterOnly: sum['presenter_only'] !== false },
      },
    },
  };
}

export interface ModelsResult {
  models: string[];
  source: 'static' | 'upstream';
  stale: boolean;
}

/** `GET /api/v1/ai/providers/{id}/models` (cached 5 min by the server); `custom` + BYOK lists the user's endpoint. */
export async function fetchModels(providerId: string, options: { byok?: ByokCredentials | null; signal?: AbortSignal } = {}): Promise<ModelsResult> {
  const res = await call(AI_PATHS.models(providerId), { method: 'GET', byok: options.byok, signal: options.signal });
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body)) throw new AIApiError(SSE_BAD_FRAME, res.status);
  const models: string[] = [];
  for (const m of Array.isArray(body['models']) ? (body['models'] as unknown[]) : []) if (isRecord(m) && typeof m['id'] === 'string') models.push(m['id']);
  return { models, source: body['source'] === 'upstream' ? 'upstream' : 'static', stale: body['stale'] === true };
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  models: string[];
  errorCode?: ErrorCode;
  reason?: string;
}

/** `POST /api/v1/ai/test`: latency and models of a server provider or of the custom endpoint (BYOK headers). */
export async function testConnection(input: { provider?: string; model?: string; probe: 'models' | 'chat'; byok?: ByokCredentials | null; signal?: AbortSignal }): Promise<TestResult> {
  const body = { ...(input.provider ? { provider: input.provider } : {}), ...(input.model ? { model: input.model } : {}), probe: input.probe };
  const res = await call(AI_PATHS.test, { method: 'POST', body, byok: input.byok, signal: input.signal });
  const out: unknown = await res.json().catch(() => null);
  if (!isRecord(out)) throw new AIApiError(SSE_BAD_FRAME, res.status);
  const latency = typeof out['latency_ms'] === 'number' ? out['latency_ms'] : 0;
  const result: TestResult = { ok: out['ok'] === true, latencyMs: latency, models: strings(out['models']) };
  const err = out['error'];
  if (!result.ok && isRecord(err)) {
    if (isErrorCode(err['code'])) result.errorCode = err['code'];
    const d = err['details'];
    if (isRecord(d) && typeof d['reason'] === 'string') result.reason = d['reason'];
  }
  return result;
}

// ---- streams -----------------------------------------------------------------------------------------------------------------

export interface ChatRequest {
  model: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** A server provider id; omitted for a custom endpoint. */
  provider?: string | undefined;
  /** Tier-3 meeting instructions: the server wraps them as untrusted data, never as a system message. */
  instructions?: string | undefined;
}

/** The wire body. There is NO system message here: the system prompt is the server's ([03] 5.1). */
export function chatBody(r: ChatRequest): Record<string, unknown> {
  const aedes: Record<string, string> = {};
  if (r.provider) aedes['provider'] = r.provider;
  if (r.instructions) aedes['instructions'] = r.instructions;
  return {
    model: r.model,
    messages: r.messages,
    stream: true,
    ...(r.temperature !== undefined ? { temperature: r.temperature } : {}),
    ...(r.topP !== undefined ? { top_p: r.topP } : {}),
    ...(r.maxTokens !== undefined ? { max_tokens: r.maxTokens } : {}),
    ...(Object.keys(aedes).length > 0 ? { aedes } : {}),
  };
}

export interface SummarizeRequest {
  captions: { speaker_peer_id: string; speaker_name: string; text: string; ts: number }[];
  chat: { peer_id: string; name: string; text: string; ts: number }[];
  language?: string | undefined;
  title?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
}

async function readEvents(res: Response, signal: AbortSignal, onEvent: (event: SSEEvent) => void): Promise<void> {
  const body = res.body;
  if (body === null) throw new AIApiError(SSE_BAD_FRAME, res.status);
  const reader = body.getReader();
  const parser = new SSEParser();
  const relay = (events: SSEEvent[]): void => {
    for (const e of events) onEvent(e);
  };
  // an abort ends a read that is waiting for the next chunk (a server gone quiet), whatever the transport does with the signal
  const stop = (): void => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      relay(parser.push(value));
      if (parser.closed) break;
    }
    if (!signal.aborted) relay(parser.end());
  } finally {
    signal.removeEventListener('abort', stop);
    // a stream that is over (or abandoned) is released; cancel() also tells the server to stop the upstream call
    stop();
  }
}

/**
 * Streams the answer of `POST /api/v1/ai/chat/completions`. Resolves when the stream ended (`[DONE]`, an error frame, or the transport
 * closing: the last two arrive as an `error` event) or when `signal` aborted (nothing more is reported). Rejects with `AIApiError` when the
 * request itself was refused (nothing streamed).
 */
export async function streamChat(request: ChatRequest, options: { byok?: ByokCredentials | null; signal: AbortSignal }, onEvent: (event: SSEEvent) => void): Promise<void> {
  const res = await call(AI_PATHS.chat, { method: 'POST', body: chatBody(request), byok: options.byok, signal: options.signal, accept: 'text/event-stream' });
  await readEvents(res, options.signal, onEvent);
}

/** Same for `POST /api/v1/ai/summarize` (`stream: true`). */
export async function streamSummarize(request: SummarizeRequest, options: { byok?: ByokCredentials | null; signal: AbortSignal }, onEvent: (event: SSEEvent) => void): Promise<void> {
  const body = {
    captions: request.captions,
    chat: request.chat,
    stream: true,
    ...(request.language ? { language: request.language } : {}),
    ...(request.title ? { title: request.title } : {}),
    ...(request.provider ? { provider: request.provider } : {}),
    ...(request.model ? { model: request.model } : {}),
  };
  const res = await call(AI_PATHS.summarize, { method: 'POST', body, byok: options.byok, signal: options.signal, accept: 'text/event-stream' });
  await readEvents(res, options.signal, onEvent);
}
