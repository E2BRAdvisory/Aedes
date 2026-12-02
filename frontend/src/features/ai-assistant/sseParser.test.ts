import { describe, expect, it } from 'vitest';

import { SSE_BAD_FRAME, SSE_INTERRUPTED, SSEParser, type SSEEvent } from './sseParser';

const enc = new TextEncoder();
const REPLACEMENT = String.fromCharCode(0xfffd);
const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (content: string): string => frame({ choices: [{ delta: { content }, finish_reason: null }] });

function feed(chunks: (string | Uint8Array)[], end = true): SSEEvent[] {
  const p = new SSEParser();
  const out: SSEEvent[] = [];
  for (const c of chunks) out.push(...p.push(c));
  if (end) out.push(...p.end());
  return out;
}

describe('SSEParser', () => {
  it('reads the opener comment, the role chunk, deltas, the finish with usage and [DONE]', () => {
    const events = feed([
      ': ok\n\n',
      frame({ choices: [{ delta: { role: 'assistant' } }] }),
      delta('Hel'),
      delta('lo'),
      frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
      'data: [DONE]\n\n',
    ]);
    expect(events).toEqual([
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
      { type: 'finish', reason: 'stop', usage: { promptTokens: 3, completionTokens: 2 } },
      { type: 'done' },
    ]);
  });

  it('is the same for any way of cutting the bytes, down to one byte at a time (a multi-byte character is never split into a replacement character)', () => {
    const text = delta('caffè ☕ 日本語 😀') + 'data: [DONE]\n\n';
    const bytes = enc.encode(text);
    const whole = feed([bytes]);
    const oneByOne = feed(Array.from(bytes, (b) => Uint8Array.of(b)));
    expect(oneByOne).toEqual(whole);
    expect(whole[0]).toEqual({ type: 'delta', text: 'caffè ☕ 日本語 😀' });
    expect(JSON.stringify(oneByOne)).not.toContain(REPLACEMENT);
  });

  it('cuts in the middle of a line and of a CRLF', () => {
    const text = 'data: {"choices":[{"delta":{"content":"ab"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    for (let i = 1; i < text.length; i++) {
      const events = feed([text.slice(0, i), text.slice(i)]);
      expect(events, 'cut at ' + String(i)).toEqual([{ type: 'delta', text: 'ab' }, { type: 'done' }]);
    }
  });

  it('accepts a lone CR as a line end, and joins the data lines of one event with a newline', () => {
    const events = feed(['data: {"choices":[{"delta":\rdata: {"content":"x"}}]}\r\r', 'data: [DONE]\n\n']);
    expect(events).toEqual([{ type: 'delta', text: 'x' }, { type: 'done' }]);
  });

  it('ignores comments, other fields and a data line without the optional space', () => {
    const events = feed([': ping\n\n', 'event: message\nid: 7\nretry: 10\ndata:' + JSON.stringify({ choices: [{ delta: { content: 'z' } }] }) + '\n\n', 'data: [DONE]\n\n']);
    expect(events).toEqual([{ type: 'delta', text: 'z' }, { type: 'done' }]);
  });

  it('turns an error frame into the error event and stops: nothing after it counts, the server sends no [DONE]', () => {
    const events = feed([delta('par'), frame({ error: { code: 'ai.upstream_timeout', message: 'slow', details: { reason: 'idle' }, requestId: 'r1' } }), delta('late'), 'data: [DONE]\n\n']);
    expect(events).toEqual([
      { type: 'delta', text: 'par' },
      { type: 'error', code: 'ai.upstream_timeout', message: 'slow', details: { reason: 'idle' }, requestId: 'r1' },
    ]);
  });

  it('is an error when the stream closes before [DONE], never a quiet success', () => {
    expect(feed([delta('half')])).toEqual([{ type: 'delta', text: 'half' }, { type: 'error', code: SSE_INTERRUPTED, message: '' }]);
    expect(feed([])).toEqual([{ type: 'error', code: SSE_INTERRUPTED, message: '' }]);
  });

  it('dispatches a last event that lacks its blank line, and a [DONE] that lacks it too', () => {
    expect(feed(['data: {"choices":[{"delta":{"content":"t"}}]}\n\ndata: [DONE]'])).toEqual([{ type: 'delta', text: 't' }, { type: 'done' }]);
  });

  it('reports a frame that is not JSON as a bad frame and ends', () => {
    expect(feed(['data: {nope\n\n', delta('after')])).toEqual([{ type: 'error', code: SSE_BAD_FRAME, message: '' }]);
  });

  it('skips shapes it does not know and an empty delta', () => {
    expect(feed([frame([1, 2]), frame({ choices: [] }), frame({ choices: [{ delta: { content: '' } }] }), 'data: [DONE]\n\n'])).toEqual([{ type: 'done' }]);
  });

  it('maps an unknown finish reason to stop and keeps length', () => {
    const events = feed([frame({ choices: [{ delta: {}, finish_reason: 'length' }] }), frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }), 'data: [DONE]\n\n']);
    expect(events.slice(0, 2)).toEqual([{ type: 'finish', reason: 'length' }, { type: 'finish', reason: 'stop' }]);
  });

  it('ignores input after the end', () => {
    const p = new SSEParser();
    p.push('data: [DONE]\n\n');
    expect(p.closed).toBe(true);
    expect(p.push(delta('x'))).toEqual([]);
    expect(p.end()).toEqual([]);
  });
});
