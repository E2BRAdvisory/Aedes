import { describe, expect, it } from 'vitest';

import { AI_BYOK_STORAGE_KEY, AI_STORAGE_KEY, AI_THREAD_MAX, createAIStore, DEFAULT_GEN_PARAMS, loadAIPrefs, maskKey, MEETING_INSTRUCTIONS_MAX } from './aiStore';
import type { StorageLike } from './settingsStore';

class Mem implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string): string | null {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v);
  }
  removeItem(k: string): void {
    this.data.delete(k);
  }
}

const cfg = { baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.5 };

describe('aiStore (P5-T26): the key', () => {
  it('shows the key only masked, in the state and anywhere it is serialised', () => {
    const ai = createAIStore(new Mem());
    ai.getState().setByok(cfg);
    ai.getState().setByokKey('sk-live-abcdef1234567890', true);
    expect(ai.getState().byokKeyHint).toBe('sk-… (24)');
    expect(JSON.stringify(ai.getState())).not.toContain('abcdef');
    expect(ai.getState().byokKeyHint).not.toContain('7890');
    expect(maskKey('short')).toBe('… (5)');
    expect(maskKey('')).toBeNull();
    expect(maskKey(null)).toBeNull();
    expect(maskKey('0123456789abcdef')).toBe('… (16)');
  });

  it('keeps the key in memory only until "Remember": nothing in the storage, and a reload has no key', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    ai.getState().setByok(cfg);
    ai.getState().setByokKey('sk-live-abcdef1234567890', false);
    expect([...mem.data.values()].join('')).not.toContain('abcdef');
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);
    expect(createAIStore(mem).getByokKey()).toBeNull();
  });

  it('writes the key on Remember, removes it when Remember is switched off and on "Forget"', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    ai.getState().setByok(cfg);
    ai.getState().setByokKey('sk-live-abcdef1234567890', true);
    expect(mem.data.get(AI_BYOK_STORAGE_KEY)).toContain('abcdef');
    ai.getState().setByokKey('sk-live-abcdef1234567890', false);
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);
    ai.getState().setByokKey('sk-live-abcdef1234567890', true);
    ai.getState().forgetByok();
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);
    expect(ai.getState()).toMatchObject({ byok: null, hasByokKey: false, byokKeyHint: null, source: 'server' });
    expect(ai.getByokKey()).toBeNull();
  });

  it('"remembered" means written: not for an http endpoint, not when the storage refuses, and it follows a later URL change', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    ai.getState().setByok({ ...cfg, baseUrl: 'http://ollama.lan/v1' }, { allowHttp: true });
    ai.getState().setByokKey('sk-live-abcdef1234567890', true);
    expect(ai.getState().byokRemembered).toBe(false);
    ai.getState().setByok(cfg);
    expect(ai.getState().byokRemembered).toBe(true);
    expect(mem.data.get(AI_BYOK_STORAGE_KEY)).toContain('abcdef');
    ai.getState().setByok({ ...cfg, baseUrl: 'http://ollama.lan/v1' }, { allowHttp: true });
    expect(ai.getState().byokRemembered).toBe(false);
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false);

    const refusing: StorageLike = { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => undefined };
    const full = createAIStore(refusing);
    full.getState().setByok(cfg);
    full.getState().setByokKey('sk-live-abcdef1234567890', true);
    expect(full.getState().byokRemembered).toBe(false);
  });

  it('accepts a plain http endpoint only when the caller passes the operator\'s allow_http, and never persists it', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    const http = { ...cfg, baseUrl: 'http://ollama.lan:11434/v1' };
    expect(ai.getState().setByok(http)).toBe(false);
    expect(ai.getState().setByok(http, { allowHttp: true })).toBe(true);
    expect(ai.getState().setByok({ ...http, baseUrl: 'ftp://x' }, { allowHttp: true })).toBe(false);
    expect(ai.getState().setByok({ ...http, baseUrl: 'http://u:p@x' }, { allowHttp: true })).toBe(false);
    ai.getState().setByokKey('sk-live-abcdef1234567890', true);
    expect(mem.data.has(AI_BYOK_STORAGE_KEY)).toBe(false); // a key that travels in clear is not kept on the device
  });
});

describe('aiStore (P5-T26): selection, parameters and thread', () => {
  it('persists source, parameters and meeting instructions with the provider choice, and reads them back', () => {
    const mem = new Mem();
    const ai = createAIStore(mem);
    ai.getState().select('cloud', 'big');
    ai.getState().setSource('custom');
    ai.getState().setParams({ temperature: 1.2, topP: 0.5, maxTokens: 512 });
    ai.getState().setMeetingInstructions('Answer in Italian');
    const again = createAIStore(mem);
    expect(again.getState()).toMatchObject({ source: 'custom', params: { temperature: 1.2, topP: 0.5, maxTokens: 512 }, meetingInstructions: 'Answer in Italian', selected: { providerId: 'cloud', model: 'big' } });
    expect(mem.data.get(AI_STORAGE_KEY)).not.toContain('sk-');
  });

  it('rejects out-of-range parameters and clamps the instructions', () => {
    const ai = createAIStore(null);
    ai.getState().setParams({ temperature: 9, topP: -1, maxTokens: 1 });
    expect(ai.getState().params).toEqual(DEFAULT_GEN_PARAMS);
    ai.getState().setParams({ maxTokens: 100.4 });
    expect(ai.getState().params.maxTokens).toBe(100);
    ai.getState().setMeetingInstructions('x'.repeat(MEETING_INSTRUCTIONS_MAX + 50));
    expect(ai.getState().meetingInstructions).toHaveLength(MEETING_INSTRUCTIONS_MAX);
  });

  it('ignores corrupt stored parameters', () => {
    const prefs = loadAIPrefs({ version: 1, source: 'evil', params: { temperature: 'hot', topP: 7, maxTokens: 99999 }, meetingInstructions: 5 });
    expect(prefs).toMatchObject({ source: 'server', params: DEFAULT_GEN_PARAMS, meetingInstructions: '' });
  });

  it('streams a private answer: deltas append only while it streams, patches settle it, the thread is bounded', () => {
    const ai = createAIStore(null);
    const s = ai.getState();
    s.addThreadMessage({ id: 'a', role: 'assistant', content: '', status: 'streaming', createdAt: 1 });
    s.appendThreadDelta('a', 'he');
    s.appendThreadDelta('a', 'llo');
    s.patchThreadMessage('a', { status: 'done' });
    s.appendThreadDelta('a', 'late');
    expect(ai.getState().thread[0]).toMatchObject({ content: 'hello', status: 'done' });
    for (let i = 0; i < AI_THREAD_MAX + 20; i++) ai.getState().addThreadMessage({ id: 'm' + String(i), role: 'user', content: 'x', status: 'done', createdAt: i });
    expect(ai.getState().thread).toHaveLength(AI_THREAD_MAX);
    expect(ai.getState().thread.at(-1)?.id).toBe('m' + String(AI_THREAD_MAX + 19));
  });

  it('resetRoom aborts the streams in flight and clears the room\'s state, but keeps the choice, the key and the first-use notice', () => {
    const ai = createAIStore(null);
    ai.getState().select('cloud', 'big');
    ai.getState().setByok(cfg);
    ai.getState().setByokKey('sk-live-abcdef1234567890', false);
    ai.getState().grantConsent('firstUse');
    ai.getState().grantConsent('broadcast');
    ai.getState().setMode('broadcast');
    ai.getState().addThreadMessage({ id: 'a', role: 'user', content: 'x', status: 'done', createdAt: 1 });
    ai.getState().appendChunk({ requestId: 'r', requestedBy: 'p', seq: 0, delta: 'x' });
    ai.getState().setSummaryJob({ status: 'streaming', text: 'partial' });
    const controller = new AbortController();
    ai.getState().registerRequest('q', controller);
    ai.getState().registerRequest('r', 'ws');
    ai.getState().resetRoom();
    expect(controller.signal.aborted).toBe(true);
    expect(ai.getState()).toMatchObject({ thread: [], streams: {}, activeRequests: {}, mode: 'private', summaryJob: { status: 'idle', text: '' }, selected: { providerId: 'cloud' }, hasByokKey: true });
    expect(ai.getState().consent).toEqual({ firstUse: true, broadcast: false, excerpts: false, summary: false });
  });

  it('an acknowledged broadcast opens its bubble once, takes the server\'s prompt from the first chunk and releases on done / error', () => {
    const ai = createAIStore(null);
    ai.getState().openStream({ requestId: 'r', requestedBy: 'me', providerName: 'P', model: 'm', prompt: 'q' });
    ai.getState().registerRequest('r', 'ws');
    ai.getState().appendChunk({ requestId: 'r', seq: 0, delta: 'a', requestedBy: 'me', requesterName: 'Me', prompt: 'q2' });
    ai.getState().openStream({ requestId: 'r', requestedBy: 'me', providerName: 'Other' });
    expect(ai.getState().streams['r']).toMatchObject({ text: 'a', providerName: 'P', prompt: 'q2', requesterName: 'Me', status: 'streaming' });
    ai.getState().fail('r', 'ai.cancelled', 'x');
    expect(ai.getState().activeRequests).toEqual({});
    expect(ai.getState().streams['r']?.status).toBe('error');
  });

  it('the test and the model lists are per source and are cleared with the endpoint', () => {
    const ai = createAIStore(null);
    ai.getState().setModels('custom', { models: ['a'], source: 'upstream', stale: false, fetchedAt: 1 });
    ai.getState().setModels('local', { models: ['b'], source: 'static', stale: true, fetchedAt: 2 });
    ai.getState().setTest({ status: 'ok', latencyMs: 5, models: ['a'] });
    ai.getState().forgetByok();
    expect(Object.keys(ai.getState().modelsByProvider)).toEqual(['local']);
    expect(ai.getState().test).toEqual({ status: 'idle' });
  });
});
