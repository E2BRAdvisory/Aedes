import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { serverLogPath } from './serverPaths.mjs';

/**
 * A private Aedes server for ONE test (resilience specs): the shared `webServer` of playwright.config.ts cannot be stopped or
 * configured by a single test without disturbing the others, so these specs start their own process on a random port, with
 * the same binary and the same base configuration (config.e2e.yaml), and may stop, kill and restart it on the same port.
 *
 * The binary is `AEDES_E2E_BINARY` (Docker run) or the one that `server.mjs` built for the shared server (local run).
 */

const here = import.meta.dirname;
const BASE_CONFIG = path.join(here, '..', 'config.e2e.yaml');

export interface TurnSettings {
  /** `turn:` URLs the browsers use (one entry per transport). */
  urls: string[];
  /** coturn `static-auth-secret`: goes to the server through AEDES_TURN_SECRET, never into a file. */
  secret: string;
  /** `turn.force_relay`: every peer uses iceTransportPolicy=relay (no host candidates: the only path is the relay). */
  forceRelay: boolean;
}

export interface ServerOptions {
  turn?: TurnSettings;
}

function binaryPath(): string {
  const configured = process.env['AEDES_E2E_BINARY'] ?? '';
  if (configured !== '') return configured;
  // the binary that server.mjs built next to its log for the shared server of this run
  return path.join(path.dirname(serverLogPath(Number(process.env['AEDES_E2E_PORT'] ?? 3100))), 'aedes');
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

/** The base configuration, with its `turn:` block replaced when `turn` is given. */
function configText(turn: TurnSettings | undefined): string {
  const base = readFileSync(BASE_CONFIG, 'utf8');
  if (turn === undefined) return base;
  const block = /^turn:\n(?:[ \t]+.*\n|\n)*/m;
  if (!block.test(base)) throw new Error('config.e2e.yaml: no turn: block to replace');
  const urls = turn.urls.map((u) => `    - "${u}"`).join('\n');
  return base.replace(block, `turn:\n  stun_urls: []\n  turn_urls:\n${urls}\n  force_relay: ${String(turn.forceRelay)}\n\n`);
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class E2EServer {
  readonly lines: string[] = [];
  private child: ChildProcess | null = null;
  private exited: Promise<ExitInfo> | null = null;

  private constructor(
    readonly port: number,
    private readonly configFile: string,
    private readonly authSecret: string,
    private readonly turnSecret: string | undefined,
  ) {}

  static async create(options: ServerOptions = {}): Promise<E2EServer> {
    const port = await freePort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aedes-e2e-private-'));
    const configFile = path.join(dir, 'config.yaml');
    writeFileSync(configFile, configText(options.turn));
    const server = new E2EServer(port, configFile, randomBytes(32).toString('hex'), options.turn?.secret);
    await server.start();
    return server;
  }

  get baseURL(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Starts the process (again, after a stop: same port, same secret, empty state) and waits until `/healthz` answers. */
  async start(): Promise<void> {
    if (this.running) throw new Error('E2EServer.start: already running');
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      AEDES_AUTH_SECRET: this.authSecret,
      // same origin as the pages under test: the WebSocket origin check compares it (02 section 1.2)
      AEDES_SERVER_PUBLIC_URL: this.baseURL,
    };
    if (this.turnSecret !== undefined) env['AEDES_TURN_SECRET'] = this.turnSecret;
    const child = spawn(binaryPath(), ['--config', this.configFile, '--listen', `127.0.0.1:${String(this.port)}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const keep = (chunk: Buffer): void => {
      this.lines.push(...chunk.toString('utf8').split('\n').filter((l) => l !== ''));
      if (this.lines.length > 4000) this.lines.splice(0, this.lines.length - 4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    this.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.lines.push(`[e2e] server exited code=${String(code)} signal=${String(signal)}`);
        resolve({ code, signal });
      });
    });
    const deadline = Date.now() + 30_000;
    const up = (): boolean => child.exitCode === null && child.signalCode === null;
    for (;;) {
      if (!up()) throw new Error(`E2EServer: the process exited before it was ready\n${this.lines.slice(-20).join('\n')}`);
      try {
        const res = await fetch(`${this.baseURL}/healthz`);
        if (res.ok) return;
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) throw new Error('E2EServer: /healthz did not answer within 30 s');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Sends `signal` and resolves when the process is gone (SIGKILL after `killAfterMs`, which is reported by the `signal` of the result). */
  async stop(signal: NodeJS.Signals = 'SIGTERM', killAfterMs = 20_000): Promise<ExitInfo> {
    const child = this.child;
    const exited = this.exited;
    if (child === null || exited === null) return { code: null, signal: null };
    if (this.running) child.kill(signal);
    const timer = setTimeout(() => {
      if (this.running) child.kill('SIGKILL');
    }, killAfterMs);
    try {
      return await exited;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits for the exit of a process that was signalled elsewhere. */
  waitForExit(): Promise<ExitInfo> {
    return this.exited ?? Promise.resolve({ code: null, signal: null });
  }

  /** The last lines of the server output, for a failing test. */
  tail(n = 400): string {
    return this.lines.slice(-n).join('\n');
  }
}
