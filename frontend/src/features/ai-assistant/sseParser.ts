/**
 * Incremental parser of the event stream of `POST /api/v1/ai/chat/completions` and `/summarize` ([03] 3.6, 6.2). Pure TypeScript:
 * no DOM, no store. Bytes (or text) go in with `push`, interpreted events come out; `end` closes the stream.
 *
 * Robustness, each one with a test:
 *  - a multi-byte UTF-8 sequence cut between two network chunks is completed by the streaming `TextDecoder` (never a U+FFFD in the middle
 *    of a word), and a `\r` at the end of a chunk waits for the `\n` that may open the next one;
 *  - lines end with LF, CRLF or CR; `: comment` lines (the `: ok` opener and the heartbeat) say nothing; `data:` lines of one event are
 *    joined with a newline; an optional single space after the colon is dropped; unknown fields (`event:`, `id:`, `retry:`) are ignored;
 *  - `data: [DONE]` ends the stream. A frame `{"error": {...}}` ends it with that error (the server sends no `[DONE]` after it);
 *  - a stream that closes before `[DONE]` (a reset, a cut proxy) is an error, never a silent success: the caller would otherwise show a
 *    truncated answer as complete;
 *  - nothing here trusts the content: a malformed JSON frame is an error, an unexpected shape is skipped.
 */
import type { AIFinishReason, ErrorCode } from '../../core/signaling/protocol.gen';

export interface SSEUsage {
  promptTokens: number;
  completionTokens: number;
}

export type SSEEvent =
  | { type: 'delta'; text: string }
  | { type: 'finish'; reason: AIFinishReason; usage?: SSEUsage }
  | { type: 'done' }
  | { type: 'error'; code: ErrorCode; message: string; details?: Record<string, string>; requestId?: string };

/** Code of a stream that ends without `[DONE]` or with an unreadable frame. */
export const SSE_INTERRUPTED: ErrorCode = 'ai.upstream_unavailable';
export const SSE_BAD_FRAME: ErrorCode = 'ai.upstream_bad_response';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const FINISH_REASONS: readonly string[] = ['stop', 'length', 'content_filter'];

function usageOf(v: unknown): SSEUsage | undefined {
  if (!isRecord(v)) return undefined;
  const p = v['prompt_tokens'];
  const c = v['completion_tokens'];
  return typeof p === 'number' && typeof c === 'number' ? { promptTokens: p, completionTokens: c } : undefined;
}

function errorOf(v: unknown): Extract<SSEEvent, { type: 'error' }> {
  const e = isRecord(v) ? v : {};
  const code = typeof e['code'] === 'string' && e['code'] !== '' ? (e['code'] as ErrorCode) : SSE_BAD_FRAME;
  const out: Extract<SSEEvent, { type: 'error' }> = { type: 'error', code, message: typeof e['message'] === 'string' ? e['message'] : '' };
  const d = e['details'];
  if (isRecord(d)) {
    const details: Record<string, string> = {};
    for (const [k, val] of Object.entries(d)) if (typeof val === 'string') details[k] = val;
    out.details = details;
  }
  if (typeof e['requestId'] === 'string') out.requestId = e['requestId'];
  return out;
}

export class SSEParser {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private buffer = '';
  private data: string[] = [];
  private finished = false;

  /** True once `[DONE]` or an error frame was seen: further input is ignored. */
  get closed(): boolean {
    return this.finished;
  }

  push(chunk: Uint8Array | string): SSEEvent[] {
    if (this.finished) return [];
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** The transport ended. A complete event without its blank line is dispatched; no `[DONE]` before is an error. */
  end(): SSEEvent[] {
    if (this.finished) return [];
    this.buffer += this.decoder.decode();
    const out = this.drain(true);
    if (!this.closed) {
      out.push({ type: 'error', code: SSE_INTERRUPTED, message: '' });
      this.finished = true;
    }
    return out;
  }

  private drain(atEnd: boolean): SSEEvent[] {
    const out: SSEEvent[] = [];
    let start = 0;
    const b = this.buffer;
    while (start < b.length && !this.finished) {
      let i = start;
      while (i < b.length && b[i] !== '\n' && b[i] !== '\r') i++;
      if (i === b.length) break; // no line end yet
      if (b[i] === '\r' && i + 1 === b.length && !atEnd) break; // a CR at the edge may be half of a CRLF
      const line = b.slice(start, i);
      start = b[i] === '\r' && b[i + 1] === '\n' ? i + 2 : i + 1;
      this.line(line, out);
    }
    this.buffer = this.finished ? '' : b.slice(start);
    if (atEnd && !this.finished) {
      if (this.buffer !== '') this.line(this.buffer, out);
      this.buffer = '';
      this.line('', out); // an event cut before its blank line still counts
    }
    return out;
  }

  private line(line: string, out: SSEEvent[]): void {
    if (line === '') {
      if (this.data.length > 0) {
        const payload = this.data.join('\n');
        this.data = [];
        this.dispatch(payload, out);
      }
      return;
    }
    if (line.startsWith(':')) return; // comment: the opener and the heartbeat
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== 'data') return;
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.data.push(value);
  }

  private dispatch(payload: string, out: SSEEvent[]): void {
    if (payload.trim() === '[DONE]') {
      out.push({ type: 'done' });
      this.finished = true;
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      out.push({ type: 'error', code: SSE_BAD_FRAME, message: '' });
      this.finished = true;
      return;
    }
    if (!isRecord(json)) return;
    if ('error' in json) {
      out.push(errorOf(json['error']));
      this.finished = true;
      return;
    }
    const choices = json['choices'];
    const choice = Array.isArray(choices) ? (choices[0] as unknown) : undefined;
    if (isRecord(choice)) {
      const delta = choice['delta'];
      const content = isRecord(delta) ? delta['content'] : undefined;
      if (typeof content === 'string' && content !== '') out.push({ type: 'delta', text: content });
      const reason = choice['finish_reason'];
      if (typeof reason === 'string') {
        const usage = usageOf(json['usage']);
        const event: SSEEvent = { type: 'finish', reason: (FINISH_REASONS.includes(reason) ? reason : 'stop') as AIFinishReason };
        if (usage) event.usage = usage;
        out.push(event);
        return;
      }
    }
    const usage = usageOf(json['usage']);
    if (usage) out.push({ type: 'finish', reason: 'stop', usage });
  }
}
