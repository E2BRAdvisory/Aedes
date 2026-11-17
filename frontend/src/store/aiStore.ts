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

export interface AIStream {
  requestId: string;
  requestedBy: string;
  requesterName: string | null;
  providerName: string | null;
  model: string | null;
  prompt: string | null;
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
  /** The user opted in to keep BYOK on this device (the blob is written once a config and a key both exist). */
  byokRemembered: boolean;
  policy: AIPolicy | null;
  streams: Record<string, AIStream>;
  summary: string | null;

  setProviders(providers: AIProviderInfo[]): void;
  select(providerId: string | null, model: string | null): void;
  /** Returns false (and changes nothing) when the config is invalid, e.g. a non-https `baseUrl`. */
  setByok(config: ByokConfig | null): boolean;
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
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

export function loadAIPrefs(raw: unknown): PersistedAI {
  const out: PersistedAI = { selected: { providerId: null, model: null } };
  if (!isRecord(raw) || raw['version'] !== AI_SCHEMA_VERSION) return out; // unknown/future versions: ignore, do not crash
  const sel = raw['selected'];
  if (isRecord(sel)) out.selected = { providerId: str(sel['providerId'], 128), model: str(sel['model'], 256) };
  return out;
}

/** [03] V2/T3: absolute https URL, no userinfo, no fragment (http is allowed only by operator policy: never accepted here). */
export function isValidByokBaseUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname !== '' && u.username === '' && u.password === '' && u.hash === '' && !v.includes('#');
  } catch {
    return false;
  }
}

function isValidByokConfig(c: unknown): c is ByokConfig {
  return (
    isRecord(c) &&
    isValidByokBaseUrl(c['baseUrl']) &&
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

  const store = createStore<AIState>()((set, get) => {
    const syncByokBlob = (): void => {
      const s = get();
      try {
        if (s.byokRemembered && byokKey !== null && s.byok !== null) {
          writeJson(storage, AI_BYOK_STORAGE_KEY, {
            version: AI_SCHEMA_VERSION,
            baseUrl: s.byok.baseUrl,
            apiKey: byokKey,
            model: s.byok.model,
            params: { temperature: s.byok.temperature },
          });
        } else storage?.removeItem(AI_BYOK_STORAGE_KEY);
      } catch {
        /* storage unavailable: BYOK stays in memory */
      }
    };
    const persistPrefs = (): void => {
      const s = get();
      writeJson(storage, AI_STORAGE_KEY, { version: AI_SCHEMA_VERSION, selected: s.selected });
    };
    const blank = (requestId: string, requestedBy: string): AIStream => ({
      requestId,
      requestedBy,
      requesterName: null,
      providerName: null,
      model: null,
      prompt: null,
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
      byokRemembered: blob !== null,
      policy: null,
      streams: {},
      summary: null,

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
      setByok: (config) => {
        if (config !== null && !isValidByokConfig(config)) return false;
        set({ byok: config });
        syncByokBlob();
        return true;
      },
      setByokKey: (key, remember) => {
        byokKey = key && key.length <= 512 ? key : null;
        set({ hasByokKey: byokKey !== null, byokRemembered: byokKey !== null && remember });
        syncByokBlob();
      },
      forgetByok: () => {
        byokKey = null;
        set({ byok: null, hasByokKey: false, byokRemembered: false });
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
          return { streams: { ...st.streams, [requestId]: { ...cur, text, status: 'done', finishReason } } };
        });
      },
      fail: (requestId, code, message, requestedBy) => {
        set((st) => {
          const cur = st.streams[requestId] ?? blank(requestId, requestedBy ?? '');
          return {
            streams: { ...st.streams, [requestId]: { ...cur, status: 'error', errorCode: code, errorMessage: message } },
          };
        });
      },
      setSummary: (summary) => {
        set({ summary });
      },
      resetRoom: () => {
        set({ streams: {}, summary: null, policy: null });
      },
    };
  });
  return Object.assign(store, { getByokKey: () => byokKey });
}

export const aiStore = createAIStore(getSafeLocalStorage());
export function useAIStore<T>(selector: (s: AIState) => T): T {
  return useStore(aiStore, selector);
}
