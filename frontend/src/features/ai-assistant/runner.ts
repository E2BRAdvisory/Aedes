/**
 * The assistant's commands: ask (private REST stream or broadcast `ai.request`), cancel, summarise. Plain TypeScript over the stores and the
 * REST client; the components (and the chat composer) call these, they never touch `fetch` or the socket.
 *
 * Rules kept here:
 *  - the system prompt is the server's: the client sends only `user`/`assistant` turns (`api.chatBody` has no other role);
 *  - a broadcast uses server providers only: a BYOK key never travels over the signaling channel and never pays for the room;
 *  - a private answer is a REST stream with an `AbortController` kept in `aiStore.activeRequests`; leaving the room aborts it
 *    (`aiStore.resetRoom`), so no answer lands in the next room;
 *  - the first send in a room of each of broadcast, chat excerpts and summary needs the user's one-click consent (`aiStore.consent`).
 */
import { getAIBroadcast, getChat } from '../../app/services';
import { AIPromptMaxLen, ChatTextMaxLen, type ErrorCode } from '../../core/signaling/protocol.gen';
import { aiStore, type AIMode } from '../../store/aiStore';
import { chatStore, CONVERSATION_ALL } from '../../store/chatStore';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { peerNameNow } from '../tabularium/chat/names';
import { AIApiError, CUSTOM_PROVIDER_ID, fetchModels, loadProviders, streamChat, streamSummarize, testConnection, type ByokCredentials, type ChatRequest, type SummarizeRequest } from './api';
import type { SSEEvent } from './sseParser';

export const AI_PROMPT_MAX = AIPromptMaxLen;
/** Previous turns sent with a private question (the server bounds them again with `max_context_messages`). */
export const PRIVATE_HISTORY_MAX = 10;
/** Excerpt of the room chat attached to a broadcast: lines and total size ([03] 5.1; the hub trims again). */
export const EXCERPT_LINES_MAX = 20;
export const EXCERPT_LINE_CHARS = 2000;
export const EXCERPT_BYTES_MAX = 16 * 1024;
/** Summary input kept client-side ([03] 5.4: the rolling caption buffer is bounded to 200k characters). */
export const SUMMARY_CHARS_MAX = 200_000;
export const SUMMARY_CHAT_LINES_MAX = 200;

const codePoints = (s: string): number => Array.from(s).length;
const newId = (): string => (typeof (globalThis.crypto as Crypto | undefined)?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

export { parseAITrigger } from './trigger';

export type AskFailure =
  | 'disabled'
  | 'empty'
  | 'too_long'
  | 'no_provider'
  | 'no_endpoint'
  | 'consent_required'
  | 'busy'
  | ErrorCode;

/** `shown`: the failure is already in a bubble of the thread (a private stream that failed); nothing needs to be given back to the question box. */
export type AskOutcome = { ok: true; mode: AIMode; id: string } | { ok: false; code: AskFailure; retryAfterSeconds?: number; shown?: true };

interface Target {
  provider: string | undefined;
  providerName: string | null;
  model: string;
  byok: ByokCredentials | null;
}

/** Where a private question goes now: the custom endpoint, or the selected (else default) server provider and its model. */
export function resolveTarget(): Target | AskFailure {
  const s = aiStore.getState();
  if (s.source === 'custom') {
    if (s.byok === null || !s.config.byokPolicy.enabled) return 'no_endpoint';
    return { provider: undefined, providerName: null, model: s.byok.model, byok: { baseUrl: s.byok.baseUrl, key: aiStore.getByokKey() } };
  }
  const id = s.selected.providerId ?? s.config.defaultProviderId ?? s.providers[0]?.id ?? null;
  const p = s.providers.find((x) => x.id === id);
  if (p === undefined) return 'no_provider';
  const model = s.selected.providerId === p.id && s.selected.model ? s.selected.model : p.defaultModel;
  if (model === '') return 'no_provider';
  return { provider: p.id, providerName: p.name, model, byok: null };
}

/** The server provider a broadcast would use (policy providers only; the selection when the policy offers it). */
export function resolveBroadcastTarget(): { providerId: string; model: string; name: string } | null {
  const s = aiStore.getState();
  const list = s.policy?.broadcastProviders ?? [];
  const wanted = s.selected.providerId;
  const p = list.find((x) => x.id === wanted) ?? list.find((x) => x.id === (s.config.defaultProviderId ?? '')) ?? list[0];
  if (p === undefined) return null;
  const model = wanted === p.id && s.selected.model !== null && p.models.includes(s.selected.model) ? s.selected.model : p.defaultModel;
  return { providerId: p.id, model, name: p.name };
}

function failureOf(e: unknown): { code: ErrorCode; retryAfterSeconds?: number } {
  if (e instanceof AIApiError) return e.retryAfterSeconds !== undefined ? { code: e.code, retryAfterSeconds: e.retryAfterSeconds } : { code: e.code };
  return { code: 'internal' };
}

/** Recent room chat lines to attach to a broadcast (the hub resolves the names from the peer ids; the client sends none). */
export function buildExcerpt(): { peerId: string; text: string; at: number }[] {
  const out: { peerId: string; text: string; at: number }[] = [];
  let bytes = 0;
  const messages = chatStore.getState().messages;
  for (let i = messages.length - 1; i >= 0 && out.length < EXCERPT_LINES_MAX; i--) {
    const m = messages[i];
    if (m === undefined || m.conversation !== CONVERSATION_ALL || m.deleted || m.kind !== 'text' || m.text.trim() === '') continue;
    const text = Array.from(m.text).slice(0, EXCERPT_LINE_CHARS).join('');
    const size = new TextEncoder().encode(text).length + 64;
    if (bytes + size > EXCERPT_BYTES_MAX) break;
    bytes += size;
    out.unshift({ peerId: m.from, text, at: m.ts });
  }
  return out;
}

// ---- ask ---------------------------------------------------------------------------------------------------------------------

export interface AskOptions {
  mode?: AIMode;
  /** Broadcast only: attach the last room chat lines as context. */
  excerpt?: boolean;
}

/** Asks the assistant. Never throws; the answer arrives in the store. */
export async function askAI(rawPrompt: string, options: AskOptions = {}): Promise<AskOutcome> {
  const s = aiStore.getState();
  if (!s.config.enabled && !(s.policy?.enabled ?? false)) return { ok: false, code: 'disabled' };
  const prompt = rawPrompt.trim();
  if (prompt === '') return { ok: false, code: 'empty' };
  if (codePoints(prompt) > AIPromptMaxLen) return { ok: false, code: 'too_long' };
  const mode = options.mode ?? s.mode;
  if (mode === 'broadcast') return askBroadcast(prompt, options.excerpt === true);
  return askPrivate(prompt);
}

async function askPrivate(prompt: string): Promise<AskOutcome> {
  const store = aiStore.getState();
  const target = resolveTarget();
  if (typeof target === 'string') return { ok: false, code: target };
  if (store.thread.some((m) => m.status === 'streaming')) return { ok: false, code: 'busy' };

  const id = newId();
  const now = Date.now();
  const history = store.thread
    .filter((m) => m.status === 'done' && m.content !== '')
    .slice(-PRIVATE_HISTORY_MAX)
    .map((m) => ({ role: m.role, content: m.content }));
  store.addThreadMessage({ id: id + ':q', role: 'user', content: prompt, status: 'done', createdAt: now });
  store.addThreadMessage({
    id,
    role: 'assistant',
    content: '',
    status: 'streaming',
    source: target.byok === null ? 'server' : 'custom',
    ...(target.providerName !== null ? { providerName: target.providerName } : {}),
    model: target.model,
    createdAt: now,
  });
  const controller = new AbortController();
  store.registerRequest(id, controller);

  const params = aiStore.getState().params;
  const request: ChatRequest = {
    model: target.model,
    messages: [...history, { role: 'user', content: prompt }],
    temperature: params.temperature,
    topP: params.topP,
    maxTokens: params.maxTokens,
    provider: target.provider,
    instructions: aiStore.getState().meetingInstructions.trim() || undefined,
  };
  const flag = { settled: false };
  const onEvent = (e: SSEEvent): void => {
    if (flag.settled) return;
    const a = aiStore.getState();
    if (e.type === 'delta') a.appendThreadDelta(id, e.text);
    else if (e.type === 'done') {
      flag.settled = true;
      a.patchThreadMessage(id, { status: 'done' });
    } else if (e.type === 'error') {
      flag.settled = true;
      a.patchThreadMessage(id, { status: 'error', errorCode: e.code });
    }
  };
  try {
    await streamChat(request, { byok: target.byok, signal: controller.signal }, onEvent);
    if (!flag.settled && controller.signal.aborted) aiStore.getState().patchThreadMessage(id, { status: 'cancelled' });
  } catch (e) {
    if (controller.signal.aborted) aiStore.getState().patchThreadMessage(id, { status: 'cancelled' });
    else {
      const f = failureOf(e);
      aiStore.getState().patchThreadMessage(id, { status: 'error', errorCode: f.code, ...(f.retryAfterSeconds !== undefined ? { retryAfterSeconds: f.retryAfterSeconds } : {}) });
    }
  } finally {
    aiStore.getState().releaseRequest(id);
  }
  const final = aiStore.getState().thread.find((m) => m.id === id);
  if (final?.status === 'error') return { ok: false, code: final.errorCode ?? 'internal', shown: true, ...(final.retryAfterSeconds !== undefined ? { retryAfterSeconds: final.retryAfterSeconds } : {}) };
  return { ok: true, mode: 'private', id };
}

/** An `ai.request` is waiting for its acknowledgement: a second click must not start a second run. */
let broadcastPending = false;

async function askBroadcast(prompt: string, withExcerpt: boolean): Promise<AskOutcome> {
  if (broadcastPending) return { ok: false, code: 'busy' };
  broadcastPending = true;
  try {
    return await sendBroadcast(prompt, withExcerpt);
  } finally {
    broadcastPending = false;
  }
}

async function sendBroadcast(prompt: string, withExcerpt: boolean): Promise<AskOutcome> {
  const store = aiStore.getState();
  if (store.source === 'custom') return { ok: false, code: 'ai.byok_disabled' }; // a custom endpoint never goes over the socket
  if (!(store.policy?.broadcastAllowed ?? false) || !store.config.features.allowBroadcast) return { ok: false, code: 'ai.capability_disabled' };
  if (!store.consent.broadcast || (withExcerpt && !store.consent.excerpts)) return { ok: false, code: 'consent_required' };
  const target = resolveBroadcastTarget();
  if (target === null) return { ok: false, code: 'no_provider' };
  if (Object.values(store.streams).some((x) => x.status === 'streaming')) return { ok: false, code: 'busy' }; // one run per room
  const params = store.params;
  // the meeting instructions are a field of the REST request only: the hub assembles a broadcast prompt itself
  const result = await getAIBroadcast().request({
    prompt,
    providerId: target.providerId,
    model: target.model,
    ...(withExcerpt ? { excerpt: buildExcerpt() } : {}),
    params: { temperature: params.temperature, maxTokens: params.maxTokens },
  });
  if (!result.ok) return { ok: false, code: result.code, ...(result.retryAfterMs !== undefined ? { retryAfterSeconds: Math.ceil(result.retryAfterMs / 1000) } : {}) };
  const self = roomStore.getState().selfPeerId ?? '';
  const a = aiStore.getState();
  a.openStream({ requestId: result.requestId, requestedBy: self, providerName: target.name, model: result.model || target.model, prompt });
  if (a.streams[result.requestId]?.status !== 'done' && a.streams[result.requestId]?.status !== 'error') a.registerRequest(result.requestId, 'ws');
  return { ok: true, mode: 'broadcast', id: result.requestId };
}

/** Stops a private stream (aborts the `fetch`: the server cancels the upstream call) or a broadcast (`ai.cancel`). */
export function cancelAI(requestId: string): void {
  const a = aiStore.getState();
  const handle = a.activeRequests[requestId];
  if (handle === undefined) {
    // somebody else's room answer: a presenter-level participant may stop it (the hub checks), so the request goes out all the same
    if (a.streams[requestId]?.status === 'streaming') void getAIBroadcast().cancel(requestId);
    return;
  }
  if (handle === 'ws') {
    void getAIBroadcast().cancel(requestId);
    return;
  }
  handle.abort();
}

// ---- summary -----------------------------------------------------------------------------------------------------------------

export interface SummaryOptions {
  language: string;
  includeChat: boolean;
  title?: string | undefined;
}

/** The inputs of a summary: final captions (newest kept when over the bound) and, on request, the room chat. */
export function buildSummaryInput(options: Pick<SummaryOptions, 'includeChat'>): Pick<SummarizeRequest, 'captions' | 'chat'> {
  const lines = collabStore.getState().captions.lines.filter((l) => l.final && l.text.trim() !== '');
  const captions: SummarizeRequest['captions'] = [];
  let chars = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l === undefined) continue;
    if (chars + l.text.length > SUMMARY_CHARS_MAX) break;
    chars += l.text.length;
    captions.unshift({ speaker_peer_id: l.peerId, speaker_name: l.name ?? peerNameNow(l.peerId) ?? '', text: l.text, ts: l.at });
  }
  const chat: SummarizeRequest['chat'] = [];
  if (options.includeChat) {
    for (const m of chatStore.getState().messages) {
      if (m.conversation !== CONVERSATION_ALL || m.deleted || m.kind !== 'text' || m.text.trim() === '') continue;
      if (chars + m.text.length > SUMMARY_CHARS_MAX) break;
      chars += m.text.length;
      chat.push({ peer_id: m.from, name: m.fromName ?? peerNameNow(m.from) ?? '', text: m.text, ts: m.ts });
    }
    chat.splice(0, Math.max(0, chat.length - SUMMARY_CHAT_LINES_MAX));
  }
  return { captions, chat };
}

/** Key of the summary request in `aiStore.activeRequests` (so that leaving the room aborts it like any other stream). */
export const SUMMARY_REQUEST_ID = 'summary';

export type SummaryOutcome = { ok: true } | { ok: false; code: 'nothing_to_summarize' | 'consent_required' | 'busy' | 'no_provider' | 'no_endpoint' | ErrorCode };

/** Summarises the meeting from the captions (and the chat). The Markdown streams into `aiStore.summaryJob`. */
export async function summarizeMeeting(options: SummaryOptions): Promise<SummaryOutcome> {
  const store = aiStore.getState();
  if (!store.consent.summary) return { ok: false, code: 'consent_required' };
  if (store.summaryJob.status === 'streaming') return { ok: false, code: 'busy' };
  const input = buildSummaryInput(options);
  if (input.captions.length === 0 && input.chat.length === 0) return { ok: false, code: 'nothing_to_summarize' };
  const target = resolveTarget();
  if (typeof target === 'string') return { ok: false, code: target === 'no_endpoint' ? 'no_endpoint' : 'no_provider' };

  const controller = new AbortController();
  store.resetSummaryJob();
  store.setSummaryJob({ status: 'streaming' });
  store.registerRequest(SUMMARY_REQUEST_ID, controller);
  const current = (): boolean => aiStore.getState().activeRequests[SUMMARY_REQUEST_ID] === controller;
  const flag = { settled: false };
  const onEvent = (e: SSEEvent): void => {
    if (flag.settled || !current()) return;
    const a = aiStore.getState();
    if (e.type === 'delta') a.setSummaryJob({ text: a.summaryJob.text + e.text });
    else if (e.type === 'done') {
      flag.settled = true;
      a.setSummaryJob({ status: 'done' });
    } else if (e.type === 'error') {
      flag.settled = true;
      a.setSummaryJob({ status: 'error', errorCode: e.code });
    }
  };
  try {
    await streamSummarize(
      { ...input, language: options.language, title: options.title, provider: target.provider, model: target.model },
      { byok: target.byok, signal: controller.signal },
      onEvent,
    );
    if (!flag.settled && controller.signal.aborted && current()) aiStore.getState().setSummaryJob({ status: 'cancelled' });
  } catch (e) {
    if (current()) {
      if (controller.signal.aborted) aiStore.getState().setSummaryJob({ status: 'cancelled' });
      else {
        const f = failureOf(e);
        const extra = e instanceof AIApiError && e.maxInputChars !== undefined ? { maxInputChars: e.maxInputChars } : {};
        aiStore.getState().setSummaryJob({ status: 'error', errorCode: f.code, ...(f.retryAfterSeconds !== undefined ? { retryAfterSeconds: f.retryAfterSeconds } : {}), ...extra });
      }
    }
  } finally {
    if (current()) aiStore.getState().releaseRequest(SUMMARY_REQUEST_ID);
  }
  return aiStore.getState().summaryJob.status === 'error' ? { ok: false, code: aiStore.getState().summaryJob.errorCode ?? 'internal' } : { ok: true };
}

export function cancelSummary(): void {
  cancelAI(SUMMARY_REQUEST_ID);
}

/** The id of the custom endpoint as a provider (for the model list of the settings). */
export const CUSTOM_ID = CUSTOM_PROVIDER_ID;

// ---- configuration, models, connection test ----------------------------------------------------------------------------------

let loadingConfig: Promise<void> | null = null;

/** Loads `GET /api/v1/ai/providers` into the store (once at a time; `force` retries after an error or a room change). Never rejects. */
export function loadAIConfig(force = false): Promise<void> {
  const s = aiStore.getState();
  if (loadingConfig !== null) return loadingConfig;
  if (!force && s.config.loadState === 'ready') return Promise.resolve();
  s.setConfig({ loadState: 'loading', errorCode: null });
  const run = (async (): Promise<void> => {
    try {
      const { config, providers } = await loadProviders();
      const a = aiStore.getState();
      a.setProviders(providers);
      a.setConfig(config);
    } catch (e) {
      const code = failureOf(e).code;
      // a server with the assistant off answers 503 `ai.disabled`: that is a state, not a failure
      if (code === 'ai.disabled' || code === 'ai.capability_disabled') aiStore.getState().setConfig({ loadState: 'ready', errorCode: null, enabled: false });
      else aiStore.getState().setConfig({ loadState: 'error', errorCode: code });
    }
  })().finally(() => {
    loadingConfig = null;
  });
  loadingConfig = run;
  return run;
}

/** Refreshes the model list of a server provider (the server caches it 5 minutes). Never rejects. */
export async function loadModels(providerId: string): Promise<void> {
  try {
    const list = await fetchModels(providerId);
    aiStore.getState().setModels(providerId, { ...list, fetchedAt: Date.now() });
  } catch {
    /* the static list of the provider stays */
  }
}

let testController: AbortController | null = null;

/** Aborts a connection test in flight (the modal closed or the endpoint changed). */
export function cancelConnectionTest(): void {
  testController?.abort();
  testController = null;
  if (aiStore.getState().test.status === 'testing') aiStore.getState().setTest({ status: 'idle' });
}

/**
 * "Test connection & fetch models" for a server provider or for the endpoint typed in the modal (`byok`, not yet saved). Fills
 * `aiStore.test` and, on success, the model list of that source.
 */
export async function runConnectionTest(input: { provider?: string; byok?: ByokCredentials | null }): Promise<void> {
  cancelConnectionTest();
  const controller = new AbortController();
  testController = controller;
  const a = aiStore.getState();
  a.setTest({ status: 'testing' });
  const key = input.byok ? CUSTOM_PROVIDER_ID : (input.provider ?? '');
  try {
    const out = await testConnection({ ...(input.provider ? { provider: input.provider } : {}), probe: 'models', byok: input.byok ?? null, signal: controller.signal });
    if (testController !== controller) return;
    if (out.ok) {
      aiStore.getState().setTest({ status: 'ok', latencyMs: out.latencyMs, models: out.models, testedAt: Date.now() });
      if (key !== '') aiStore.getState().setModels(key, { models: out.models, source: 'upstream', stale: false, fetchedAt: Date.now() });
    } else {
      aiStore.getState().setTest({ status: 'error', errorCode: out.errorCode ?? 'ai.upstream_unavailable', ...(out.reason !== undefined ? { reason: out.reason } : {}), testedAt: Date.now() });
    }
  } catch (e) {
    if (controller.signal.aborted || testController !== controller) return;
    const reason = e instanceof AIApiError ? e.reason : undefined;
    aiStore.getState().setTest({ status: 'error', errorCode: failureOf(e).code, ...(reason !== undefined ? { reason } : {}), testedAt: Date.now() });
  } finally {
    if (testController === controller) testController = null;
  }
}

// ---- sharing -----------------------------------------------------------------------------------------------------------------

/**
 * Posts an AI answer (or a summary) to the room as an ordinary chat message over the DataChannel ([03] 5.1: "Share answer to room"). The text
 * carries its own "AI-generated" label (the caller writes it): the room must never take a model's words for the sharer's. Cut at the chat limit.
 */
export function shareToRoom(text: string): ReturnType<ReturnType<typeof getChat>['send']> {
  const cps = Array.from(text);
  const body = cps.length > ChatTextMaxLen ? cps.slice(0, ChatTextMaxLen - 1).join('') + '…' : text;
  return getChat().send({ text: body });
}
