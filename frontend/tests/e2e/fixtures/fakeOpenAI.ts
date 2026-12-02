import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A fake OpenAI-compatible provider for the AI specs (03 section 7.3), on a random port. It answers `GET /v1/models` and
 * `POST /v1/chat/completions` (streamed with Server-Sent Events, or as one JSON document), and tells from the system prompt which
 * of the three jobs of the gateway a request is:
 *  - the translation engine (non-streaming): the answer is `[<target>] <text>`;
 *  - the meeting summariser: a Markdown document with the four headings of 03 section 5.4;
 *  - the assistant: the answer is `Fake answer to: <question>`, one word per event; a question that contains `SLOW` streams one
 *    word every 50 ms until the client goes away, which the fake notices (`aborted()`).
 * Every request is recorded (path, headers, parsed body).
 */
export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string;
  body: unknown;
}

export interface FakeOpenAI {
  /** `http://127.0.0.1:<port>/v1`: the `base_url` of the provider. */
  readonly baseURL: string;
  readonly port: number;
  requests(): RecordedRequest[];
  /** Chat-completion requests seen so far, by kind. */
  completions(kind: 'chat' | 'translate' | 'summary'): RecordedRequest[];
  /** Streams that ended because the client closed the connection. */
  aborted(): number;
  /** Streams that were still running when the client closed the connection are counted here as soon as the fake sees it; this one is 'currently streaming'. */
  streaming(): number;
  close(): Promise<void>;
}

const SUMMARY = `## Executive summary
The team agreed to ship the release on Friday.

## Decisions
- Ship on Friday.

## Action items
| Owner | Action | Due |
|---|---|---|
| Unassigned | Prepare the release notes | - |

## Open questions
- None.
`;

interface ChatBody {
  stream?: boolean;
  model?: string;
  messages?: { role?: string; content?: unknown }[];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'object' && p !== null && 'text' in p ? String((p as { text: unknown }).text) : '')).join('');
  return '';
}

function kindOf(body: ChatBody): 'chat' | 'translate' | 'summary' {
  const system = (body.messages ?? []).filter((m) => m.role === 'system').map((m) => textOf(m.content).toLowerCase()).join('\n');
  if (system.includes('translation engine of aedes')) return 'translate';
  if (system.includes('meeting summariser')) return 'summary';
  return 'chat';
}

function lastUser(body: ChatBody): string {
  const users = (body.messages ?? []).filter((m) => m.role === 'user');
  return textOf(users.at(-1)?.content);
}

export async function startFakeOpenAI(): Promise<FakeOpenAI> {
  const seen: RecordedRequest[] = [];
  let abortedStreams = 0;
  let streams = 0;

  const chunk = (delta: string, finish: string | null = null): string =>
    `data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'fake-1', choices: [{ index: 0, delta: delta === '' ? {} : { content: delta }, finish_reason: finish }] })}\n\n`;

  const streamText = (res: ServerResponse, words: string[], slow: boolean): void => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': ok\n\n');
    streams++;
    let i = 0;
    let finished = false;
    const timer = setInterval(
      () => {
        if (finished) return;
        if (i < words.length) {
          res.write(chunk((i === 0 ? '' : ' ') + (words[i] ?? '')));
          i++;
          return;
        }
        if (slow) {
          res.write(chunk(' still')); // never ends by itself: only the client leaving stops it
          return;
        }
        finished = true;
        clearInterval(timer);
        res.write(chunk('', 'stop'));
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'fake-1', choices: [], usage: { prompt_tokens: 12, completion_tokens: words.length, total_tokens: 12 + words.length } })}\n\n`);
        res.end('data: [DONE]\n\n');
        streams--;
      },
      slow ? 50 : 15,
    );
    res.on('close', () => {
      if (!finished) {
        finished = true;
        clearInterval(timer);
        abortedStreams++;
        streams--;
      }
    });
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const auth = req.headers['authorization'];
      seen.push({ method: req.method ?? '', path: url.pathname, authorization: typeof auth === 'string' ? auth : '', body });
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-1', object: 'model' }, { id: 'fake-2', object: 'model' }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const chat = (body ?? {}) as ChatBody;
        const kind = kindOf(chat);
        const question = lastUser(chat);
        let answer: string;
        if (kind === 'translate') {
          const target = /into ([A-Za-z ()-]+?)[.\n]/.exec((chat.messages ?? []).map((m) => textOf(m.content)).join('\n'))?.[1] ?? 'xx';
          const inner = /<<<AEDES_DATA[^>]*>>>\n?([\s\S]*?)\n?<<<END_AEDES_DATA/.exec(question)?.[1] ?? question;
          answer = `[${target}] ${inner.trim()}`;
        } else if (kind === 'summary') {
          answer = SUMMARY;
        } else {
          answer = `Fake answer to: ${question.replace(/\s+/g, ' ').trim().slice(0, 200)}`;
        }
        if (chat.stream === true) {
          const words = kind === 'summary' ? answer.split(/(?<=\n)/) : answer.split(' ');
          streamText(res, kind === 'summary' ? words.map((w, i) => (i === 0 ? w : w)) : words, question.includes('SLOW'));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-fake',
            object: 'chat.completion',
            created: 1,
            model: 'fake-1',
            choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  };

  const server: Server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${String(port)}/v1`,
    port,
    requests: () => [...seen],
    completions: (kind) => seen.filter((r) => r.path === '/v1/chat/completions' && kindOf((r.body ?? {}) as ChatBody) === kind),
    aborted: () => abortedStreams,
    streaming: () => streams,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
