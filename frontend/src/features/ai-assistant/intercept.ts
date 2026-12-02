/**
 * The chat composer's hook into the assistant. Entry-bundle code, kept tiny: the pattern, the availability check and a dynamic import of the
 * runner (REST client, SSE parser, stores glue), which loads only when a question is really asked.
 */
import { uiStore } from '../../store/uiStore';
import { parseAITrigger } from './trigger';
import type { AskFailure } from './runner';

export type AIInterception = { kind: 'plain' } | { kind: 'ask'; question: string };

/** `text` is an `@ai` question when the assistant is available to this participant; otherwise it is an ordinary message (`@ai` as text). */
export function interceptAI(text: string, available: boolean): AIInterception {
  if (!available) return { kind: 'plain' };
  const question = parseAITrigger(text);
  return question === null ? { kind: 'plain' } : { kind: 'ask', question };
}

/**
 * Sends the question to the assistant and shows the Assistant tab, where the answer streams. Resolves with a failure to put back in the
 * composer's notice, or null on success. Never rejects.
 */
export async function askFromComposer(question: string): Promise<{ code: AskFailure; retryAfterSeconds?: number } | null> {
  if (question === '') return { code: 'empty' };
  try {
    const runner = await import('./runner');
    await runner.loadAIConfig();
    uiStore.getState().openTabularium('assistant');
    const out = await runner.askAI(question);
    if (out.ok || out.shown === true) return null; // a failed stream is shown in its bubble of the Assistant tab
    return { code: out.code, ...(out.retryAfterSeconds !== undefined ? { retryAfterSeconds: out.retryAfterSeconds } : {}) };
  } catch {
    return { code: 'internal' };
  }
}
