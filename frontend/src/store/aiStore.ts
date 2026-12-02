/**
 * AI slice (01 section 5.2, 03 section 6.5). Persistence:
 *  - provider/model selection: `aedes:ai:v1`;
 *  - BYOK: in memory only by default. With the explicit opt-in ("Remember on this device") `{baseUrl, apiKey, model,
 *    params}` is written to `aedes.ai.byok.v1` (name prescribed by 03 section 6.5) and removed when the key is forgotten.
 * The API key is NOT part of the Zustand state (so `JSON.stringify(getState())` and devtools never contain it): it lives
 * in the closure of the store and is read through `getByokKey()`, only to be sent to the Aedes backend.
 */
import { createStore, type StoreApi, useStore } from 'zustand';

import type { AIProviderInfo } from '../core/events/EventBus';
import type { AIFinishReason, AIPolicy, ErrorCode } from '../core/signaling/protocol.gen';
import { getSafeLocalStorage, isRecord, readJson, type StorageLike, writeJson } from './settingsStore';

export const AI_STORAGE_KEY = 'aedes:ai:v1';
export const AI_BYOK_STORAGE_KEY = 'aedes.ai.byok.v1';
export const AI_SCHEMA_VERSION = 1;

export interface ByokConfig {
  baseUrl: string;
  model: string;
  temperature: number;
}

/** Where a private question goes: a provider the server holds a key for, or the user's own endpoint (BYOK). */
export type AISource = 'server' | 'custom';
/** Private: REST SSE, only for me. Broadcast: `ai.request` over the signaling socket, the room sees the answer (server providers only). */
export type AIMode = 'private' | 'broadcast';

export interface GenParams {
  temperature: number;
  topP: number;
  maxTokens: number;
}
export const DEFAULT_GEN_PARAMS: GenParams = { temperature: 0.7, topP: 1, maxTokens: 1024 };
export const MEETING_INSTRUCTIONS_MAX = 1000;

/** `GET /api/v1/ai/providers` without the provider list (that one is `providers`): the server's switches and the BYOK policy. */
export interface AIConfig {
  loadState: 'idle' | 'loading' | 'ready' | 'error';
  /** Stable error code of a failed load (`ai.disabled` is not an error: `enabled` is false). */
  errorCode: ErrorCode | null;
  enabled: boolean;
  defaultProviderId: string | null;
  byokPolicy: { enabled: boolean; allowHttp: boolean; allowedBaseUrlPatterns: string[] };
  features: {
    allowBroadcast: boolean;
    summarize: { enabled: boolean; presenterOnly: boolean };
  };
}

export const INITIAL_AI_CONFIG: AIConfig = {
  loadState: 'idle',
  errorCode: null,
  enabled: false,
  defaultProviderId: null,
  byokPolicy: { enabled: false, allowHttp: false, allowedBaseUrlPatterns: [] },
  features: { allowBroadcast: false, summarize: { enabled: false, presenterOnly: true } },
};

export interface ModelList {
  models: string[];
  source: 'static' | 'upstream';
  stale: boolean;
  fetchedAt: number;
}

export interface ConnectionTestState {
  status: 'idle' | 'testing' | 'ok' | 'error';
  latencyMs?: number;
  models?: string[];
  errorCode?: ErrorCode;
  /** `details.reason` of the error (`private_address`, ...). */
  reason?: string;
  testedAt?: number;
}

/** One line of the PRIVATE thread (the broadcast answers live in `streams`: they come from the room). */
export interface AIThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  errorCode?: ErrorCode;
  /** Seconds the server asked to wait (429). */
  retryAfterSeconds?: number;
  source?: AISource;
  providerName?: string;
  model?: string;
  createdAt: number;
}

export const AI_THREAD_MAX = 200;

export interface SummaryJob {
  status: 'idle' | 'streaming' | 'done' | 'error' | 'cancelled';
  text: string;
  errorCode: ErrorCode | null;
  retryAfterSeconds?: number;
  /** `details.max_input_chars` of a 413. */
  maxInputChars?: number;
}
export const INITIAL_SUMMARY_JOB: SummaryJob = { status: 'idle', text: '', errorCode: null };

export interface AIConsent {
  /** The first-use notice was acknowledged (this session). */
  firstUse: boolean;
  /** Per room: broadcast, chat excerpts, summary. */
  broadcast: boolean;
  excerpts: boolean;
  summary: boolean;
}
export const INITIAL_AI_CONSENT: AIConsent = { firstUse: false, broadcast: false, excerpts: false, summary: false };

export interface AIStream {
  requestId: string;
  requestedBy: string;
  requesterName: string | null;
  providerName: string | null;
  model: string | null;
  prompt: string | null;
  /** When the first chunk (or the acknowledgement) reached this client: orders the room's answers with the private thread. */
  startedAt: number;
  text: string;
  nextSeq: number;
  status: 'streaming' | 'done' | 'error';
  finishReason: AIFinishReason | null;
  errorCode: ErrorCode | null;
  errorMessage: string | null;
}

export interface AIChunkInput {
  requestId: string;
  seq: number;
  delta: string;
  requestedBy: string;
  requesterName?: string | undefined;
  providerName?: string | undefined;
  model?: string | undefined;
  prompt?: string | undefined;
}

export interface AIState {
  providers: AIProviderInfo[];
  selected: { providerId: string | null; model: string | null };
  byok: ByokConfig | null;
  hasByokKey: boolean;
  /** The key with its middle hidden (`sk-…a1b2`) for the settings: the real one never enters the state. */
  byokKeyHint: string | null;
  /** The user opted in to keep BYOK on this device (the blob is written once a config and a key both exist). */
  byokRemembered: boolean;
  policy: AIPolicy | null;
  streams: Record<string, AIStream>;
  summary: string | null;

  // ---- P5-T26 -----------------------------------------------------------------------------------------------------
  config: AIConfig;
  source: AISource;
  params: GenParams;
  meetingInstructions: string;
  modelsByProvider: Record<string, ModelList>;
  test: ConnectionTestState;
  thread: AIThreadMessage[];
  /** In-flight requests: the `AbortController` of a REST stream, or 'ws' for a broadcast. Never serialised (an AbortController is `{}`). */
  activeRequests: Record<string, AbortController | 'ws'>;
  mode: AIMode;
  consent: AIConsent;
  summaryJob: SummaryJob;

  setConfig(patch: Partial<AIConfig>): void;
  setSource(source: AISource): void;
  setParams(patch: Partial<GenParams>): void;
  setMeetingInstructions(text: string): void;
  setModels(providerId: string, list: ModelList): void;
  setTest(test: ConnectionTestState): void;
  setMode(mode: AIMode): void;
  grantConsent(key: keyof AIConsent): void;
  addThreadMessage(message: AIThreadMessage): void;
  appendThreadDelta(id: string, delta: string): void;
  patchThreadMessage(id: string, patch: Partial<Omit<AIThreadMessage, 'id'>>): void;
  clearThread(): void;
  registerRequest(requestId: string, handle: AbortController | 'ws'): void;
  releaseRequest(requestId: string): void;
  /** Opens (or keeps) the stream of a broadcast whose `ai.request` was acknowledged: the bubble exists before the first chunk. */
  openStream(input: { requestId: string; requestedBy: string; providerName?: string | undefined; model?: string | undefined; prompt?: string | undefined }): void;
  setSummaryJob(patch: Partial<SummaryJob>): void;
  resetSummaryJob(): void;

  setProviders(providers: AIProviderInfo[]): void;
  select(providerId: string | null, model: string | null): void;
  /** Returns false (and changes nothing) when the config is invalid, e.g. a non-https `baseUrl`. */
  setByok(config: ByokConfig | null, options?: { allowHttp?: boolean }): boolean;
  setByokKey(key: string | null, remember: boolean): void;
  /** "Forget key": clears key, BYOK config, memory and storage. */
  forgetByok(): void;
  setPolicy(policy: AIPolicy | null): void;
  appendChunk(chunk: AIChunkInput): void;
  finish(requestId: string, text: string, finishReason: AIFinishReason, meta?: { requestedBy: string }): void;
  fail(requestId: string, code: ErrorCode, message: string, requestedBy?: string): void;
  setSummary(summary: string | null): void;
  /** Room-scoped state only (streams, summary, policy); provider selection and BYOK survive. */
  resetRoom(): void;
}

interface PersistedAI {
  selected: AIState['selected'];
  source: AISource;
  params: GenParams;
  meetingInstructions: string;
}

const inRange = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Masks a key for display: `sk-…a1b2` (never the whole key; a short key shows nothing of itself). */
export function maskKey(key: string | null): string | null {
  if (key === null || key === '') return null;
  // never a character of the secret part: at most the 3-character prefix, and the length
  const head = key.startsWith('sk-') ? 'sk-' : '';
  return `${head}… (${key.length})`;
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

export function loadAIPrefs(raw: unknown): PersistedAI {
  const out: PersistedAI = { selected: { providerId: null, model: null }, source: 'server', params: { ...DEFAULT_GEN_PARAMS }, meetingInstructions: '' };
  if (!isRecord(raw) || raw['version'] !== AI_SCHEMA_VERSION) return out; // unknown/future versions: ignore, do not crash
  const sel = raw['selected'];
  if (isRecord(sel)) out.selected = { providerId: str(sel['providerId'], 128), model: str(sel['model'], 256) };
  if (raw['source'] === 'custom') out.source = 'custom';
  const p = raw['params'];
  if (isRecord(p)) {
    if (inRange(p['temperature'], 0, 2)) out.params.temperature = p['temperature'];
    if (inRange(p['topP'], 0, 1)) out.params.topP = p['topP'];
    if (inRange(p['maxTokens'], 16, 8192)) out.params.maxTokens = Math.round(p['maxTokens']);
  }
  const mi = raw['meetingInstructions'];
  if (typeof mi === 'string' && mi.length <= MEETING_INSTRUCTIONS_MAX) out.meetingInstructions = mi;
  return out;
}

/** [03] V2/T3: absolute https URL, no userinfo, no fragment (http is allowed only by operator policy: never accepted here). */
export function isValidByokBaseUrl(v: unknown, allowHttp = false): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || (allowHttp && u.protocol === 'http:')) && u.hostname !== '' && u.username === '' && u.password === '' && u.hash === '' && !v.includes('#');
  } catch {
    return false;
  }
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

function isValidByokConfig(c: unknown, allowHttp = false): c is ByokConfig {
  return (
    isRecord(c) &&
    (allowHttp ? isValidByokBaseUrl(c['baseUrl'], true) : isValidByokBaseUrl(c['baseUrl'])) &&
    str(c['model'], 256) !== null &&
    typeof c['temperature'] === 'number' &&
    Number.isFinite(c['temperature']) &&
    c['temperature'] >= 0 &&
    c['temperature'] <= 2
  );
}

interface ByokBlob {
  config: ByokConfig;
  apiKey: string;
}

export function loadByokBlob(raw: unknown): ByokBlob | null {
  if (!isRecord(raw) || raw['version'] !== AI_SCHEMA_VERSION) return null;
  const apiKey = str(raw['apiKey'], 512);
  const baseUrl = isValidByokBaseUrl(raw['baseUrl']) ? raw['baseUrl'] : null;
  const model = str(raw['model'], 256);
  const params = raw['params'];
  const t = isRecord(params) ? params['temperature'] : undefined;
  if (!apiKey || !baseUrl || !model || typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) return null;
  return { config: { baseUrl, model, temperature: t }, apiKey };
}

export type AIStoreApi = StoreApi<AIState> & { getByokKey(): string | null };

export function createAIStore(storage: StorageLike | null): AIStoreApi {
  const prefs = loadAIPrefs(readJson(storage, AI_STORAGE_KEY));
  const rawBlob = readJson(storage, AI_BYOK_STORAGE_KEY);
  const blob = loadByokBlob(rawBlob);
  if (rawBlob !== undefined && blob === null) {
    try {
      storage?.removeItem(AI_BYOK_STORAGE_KEY); // invalid or foreign blob: drop it
    } catch {
      /* ignore */
    }
  }
  let byokKey: string | null = blob?.apiKey ?? null;
  /** What the user asked for ("Remember on this device"); `byokRemembered` in the state says what was really written. */
  let wantRemember = blob !== null;

  const store = createStore<AIState>()((set, get) => {
    const syncByokBlob = (): void => {
      const s = get();
      try {
        let persisted = false;
        const persist = wantRemember && byokKey !== null && s.byok !== null && isValidByokBaseUrl(s.byok.baseUrl);
        if (persist && byokKey !== null && s.byok !== null) {
          const written = writeJson(storage, AI_BYOK_STORAGE_KEY, {
            version: AI_SCHEMA_VERSION,
            baseUrl: s.byok.baseUrl,
            apiKey: byokKey,
            model: s.byok.model,
            params: { temperature: s.byok.temperature },
          });
          persisted = written;
        } else storage?.removeItem(AI_BYOK_STORAGE_KEY);
        if (persisted !== get().byokRemembered) set({ byokRemembered: persisted });
      } catch {
        /* storage unavailable: BYOK stays in memory, and is not "remembered" */
        if (get().byokRemembered) set({ byokRemembered: false });
      }
    };
    const persistPrefs = (): void => {
      const s = get();
      writeJson(storage, AI_STORAGE_KEY, {
        version: AI_SCHEMA_VERSION,
        selected: s.selected,
        source: s.source,
        params: s.params,
        meetingInstructions: s.meetingInstructions,
      });
    };
    const blank = (requestId: string, requestedBy: string): AIStream => ({
      requestId,
      requestedBy,
      requesterName: null,
      providerName: null,
      model: null,
      prompt: null,
      startedAt: Date.now(),
      text: '',
      nextSeq: 0,
      status: 'streaming',
      finishReason: null,
      errorCode: null,
      errorMessage: null,
    });

    return {
      providers: [],
      selected: prefs.selected,
      byok: blob?.config ?? null,
      hasByokKey: byokKey !== null,
      byokKeyHint: maskKey(byokKey),
      byokRemembered: blob !== null,
      policy: null,
      streams: {},
      summary: null,
      config: INITIAL_AI_CONFIG,
      source: prefs.source,
      params: prefs.params,
      meetingInstructions: prefs.meetingInstructions,
      modelsByProvider: {},
      test: { status: 'idle' },
      thread: [],
      activeRequests: {},
      mode: 'private',
      consent: { ...INITIAL_AI_CONSENT },
      summaryJob: INITIAL_SUMMARY_JOB,

      setProviders: (providers) => {
        set((s) => {
          // drop a persisted selection that the server no longer offers
          const p = providers.find((x) => x.id === s.selected.providerId);
          let selected = s.selected;
          if (s.selected.providerId !== null) {
            if (!p) selected = { providerId: null, model: null };
            else if (s.selected.model && p.models.length > 0 && !p.models.includes(s.selected.model)) {
              selected = { providerId: p.id, model: p.defaultModel };
            }
          }
          return { providers, selected };
        });
        persistPrefs();
      },
      select: (providerId, model) => {
        set({ selected: { providerId, model } });
        persistPrefs();
      },
      setByok: (config, options) => {
        // http is accepted only when the caller passes the operator's `byok.allow_http` (the server stays authoritative)
        if (config !== null && !isValidByokConfig(config) && !(options?.allowHttp === true && isValidByokConfig(config, true))) return false;
        set({ byok: config });
        syncByokBlob();
        return true;
      },
      setByokKey: (key, remember) => {
        byokKey = key && key.length <= 512 ? key : null;
        wantRemember = byokKey !== null && remember;
        set({ hasByokKey: byokKey !== null, byokKeyHint: maskKey(byokKey) });
        syncByokBlob();
      },
      forgetByok: () => {
        byokKey = null;
        wantRemember = false;
        set((st) => ({ byok: null, hasByokKey: false, byokKeyHint: null, byokRemembered: false, source: 'server', test: { status: 'idle' }, modelsByProvider: omitKey(st.modelsByProvider, 'custom') }));
        persistPrefs();
        syncByokBlob();
      },
      setPolicy: (policy) => {
        set({ policy });
      },
      appendChunk: (c) => {
        set((st) => {
          const cur = st.streams[c.requestId] ?? blank(c.requestId, c.requestedBy);
          if (cur.status !== 'streaming' || c.seq < cur.nextSeq) return st; // duplicate or late chunk
          const next: AIStream = {
            ...cur,
            text: cur.text + c.delta,
            nextSeq: c.seq + 1,
            requesterName: c.requesterName ?? cur.requesterName,
            providerName: c.providerName ?? cur.providerName,
            model: c.model ?? cur.model,
            prompt: c.prompt ?? cur.prompt,
          };
          return { streams: { ...st.streams, [c.requestId]: next } };
        });
      },
      finish: (requestId, text, finishReason, meta) => {
        set((st) => {
          const cur = st.streams[requestId] ?? blank(requestId, meta?.requestedBy ?? '');
          // `done` carries the authoritative full text: it also repairs gaps from dropped chunks
          return { streams: { ...st.streams, [requestId]: { ...cur, text, status: 'done', finishReason } }, activeRequests: omitKey(st.activeRequests, requestId) };
        });
      },
      fail: (requestId, code, message, requestedBy) => {
        set((st) => {
          const cur = st.streams[requestId] ?? blank(requestId, requestedBy ?? '');
          return {
            streams: { ...st.streams, [requestId]: { ...cur, status: 'error', errorCode: code, errorMessage: message } },
            activeRequests: omitKey(st.activeRequests, requestId),
          };
        });
      },
      setSummary: (summary) => {
        set({ summary });
      },
      resetRoom: () => {
        // a request still running belongs to the room that is gone: the REST streams are cut now, not left to finish into the next room
        for (const handle of Object.values(get().activeRequests)) if (handle !== 'ws') handle.abort();
        set({ streams: {}, summary: null, policy: null, thread: [], activeRequests: {}, summaryJob: INITIAL_SUMMARY_JOB, mode: 'private', consent: { ...INITIAL_AI_CONSENT, firstUse: get().consent.firstUse } });
      },

      setConfig: (patch) => {
        set((st) => ({ config: { ...st.config, ...patch } }));
      },
      setSource: (source) => {
        set({ source });
        persistPrefs();
      },
      setParams: (patch) => {
        set((st) => {
          const p = { ...st.params, ...patch };
          return {
            params: {
              temperature: inRange(p.temperature, 0, 2) ? p.temperature : st.params.temperature,
              topP: inRange(p.topP, 0, 1) ? p.topP : st.params.topP,
              maxTokens: inRange(p.maxTokens, 16, 8192) ? Math.round(p.maxTokens) : st.params.maxTokens,
            },
          };
        });
        persistPrefs();
      },
      setMeetingInstructions: (text) => {
        set({ meetingInstructions: text.slice(0, MEETING_INSTRUCTIONS_MAX) });
        persistPrefs();
      },
      setModels: (providerId, list) => {
        set((st) => ({ modelsByProvider: { ...st.modelsByProvider, [providerId]: list } }));
      },
      setTest: (test) => {
        set({ test });
      },
      setMode: (mode) => {
        set({ mode });
      },
      grantConsent: (key) => {
        set((st) => ({ consent: { ...st.consent, [key]: true } }));
      },
      addThreadMessage: (message) => {
        set((st) => ({ thread: [...st.thread, message].slice(-AI_THREAD_MAX) }));
      },
      appendThreadDelta: (id, delta) => {
        set((st) => ({ thread: st.thread.map((m) => (m.id === id && m.status === 'streaming' ? { ...m, content: m.content + delta } : m)) }));
      },
      patchThreadMessage: (id, patch) => {
        set((st) => ({ thread: st.thread.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
      },
      clearThread: () => {
        set({ thread: [] });
      },
      registerRequest: (requestId, handle) => {
        set((st) => ({ activeRequests: { ...st.activeRequests, [requestId]: handle } }));
      },
      releaseRequest: (requestId) => {
        set((st) => ({ activeRequests: omitKey(st.activeRequests, requestId) }));
      },
      openStream: ({ requestId, requestedBy, providerName, model, prompt }) => {
        set((st) => {
          const cur = st.streams[requestId] ?? blank(requestId, requestedBy);
          return {
            streams: {
              ...st.streams,
              [requestId]: { ...cur, requestedBy: cur.requestedBy || requestedBy, providerName: cur.providerName ?? providerName ?? null, model: cur.model ?? model ?? null, prompt: cur.prompt ?? prompt ?? null },
            },
          };
        });
      },
      setSummaryJob: (patch) => {
        set((st) => ({ summaryJob: { ...st.summaryJob, ...patch } }));
      },
      resetSummaryJob: () => {
        set({ summaryJob: INITIAL_SUMMARY_JOB });
      },
    };
  });
  return Object.assign(store, { getByokKey: () => byokKey });
}

export const aiStore = createAIStore(getSafeLocalStorage());
export function useAIStore<T>(selector: (s: AIState) => T): T {
  return useStore(aiStore, selector);
}
