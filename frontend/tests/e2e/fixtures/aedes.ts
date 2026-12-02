import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';

import { serverLogPath } from './serverPaths.mjs';

/**
 * Extra Aedes servers for the specs that need a configuration the shared Playwright server does not have (an AI
 * provider on a random port, an embedding origin, a redirect URL). Every call starts its own process of the same binary
 * as the shared server, on its own random port, with its own log, and stops it at the end of the test. The base
 * configuration is `config.e2e.yaml` plus the top-level blocks of the caller.
 */
export interface AedesInstance {
  /** `http://127.0.0.1:<port>`: also the public URL the server believes (the Origin of the pages must match it). */
  readonly baseURL: string;
  readonly port: number;
  readonly logPath: string;
  /** The text the server wrote so far (stdout and stderr). */
  log(): string;
  stop(): Promise<void>;
}

const configPath = path.join(import.meta.dirname, '..', 'config.e2e.yaml');

/** A TCP port that was free a moment ago (bound on 0 and released). */
export async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => {
        resolve(port);
      });
    });
  });
}

/** The server binary of this run: AEDES_E2E_BINARY (Docker) or the one `server.mjs` built next to the log of the shared server. */
export function serverBinary(): string {
  const fromEnv = process.env['AEDES_E2E_BINARY'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const sharedPort = Number(process.env['AEDES_E2E_PORT'] ?? 3100);
  const built = path.join(path.dirname(serverLogPath(sharedPort)), 'aedes');
  if (!existsSync(built)) throw new Error(`no server binary: set AEDES_E2E_BINARY (looked for ${built})`);
  return built;
}

/** Top-level keys of a YAML text (lines that start in column 0 with `key:`). */
function topLevelKeys(yaml: string): string[] {
  return [...yaml.matchAll(/^([a-z_]+):/gm)].map((m) => m[1] ?? '');
}

/**
 * @param extraYaml top-level blocks appended to `config.e2e.yaml` (a key the base already has is an error: the tests state
 *   what they change, they do not override silently)
 * @param env extra environment of the process
 */
export async function startAedes(extraYaml: string, env: Record<string, string> = {}): Promise<AedesInstance> {
  const base = readFileSync(configPath, 'utf8');
  const clash = topLevelKeys(extraYaml).filter((k) => topLevelKeys(base).includes(k));
  if (clash.length > 0) throw new Error(`startAedes: the base configuration already has ${clash.join(', ')}`);
  const port = await freePort();
  const dir = path.dirname(serverLogPath(port));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, `${base}\n${extraYaml}\n`);
  const logPath = serverLogPath(port);
  const out = createWriteStream(logPath, { flags: 'w' });
  let text = '';
  const baseURL = `http://127.0.0.1:${String(port)}`;
  const child: ChildProcess = spawn(serverBinary(), ['--config', file, '--listen', `127.0.0.1:${String(port)}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AEDES_AUTH_SECRET: randomBytes(32).toString('hex'), AEDES_SERVER_PUBLIC_URL: baseURL, ...env },
  });
  // `exit.code` stays undefined while the process runs (an object, so that the closures below are not narrowed to a constant)
  const exit: { code?: number | null } = {};
  child.on('exit', (code) => {
    exit.code = code;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      out.write(chunk);
      text += chunk.toString('utf8');
    });
  }
  const stop = async (): Promise<void> => {
    if (!('code' in exit)) {
      const done = new Promise<void>((resolve) => {
        child.once('exit', () => {
          resolve();
        });
      });
      child.kill('SIGTERM');
      await Promise.race([done, new Promise<void>((resolve) => setTimeout(resolve, 8_000))]);
      if (!('code' in exit)) child.kill('SIGKILL');
    }
    await new Promise<void>((resolve) => out.end(resolve));
  };
  const deadline = Date.now() + 30_000;
  for (;;) {
    if ('code' in exit) throw new Error(`startAedes: the server exited with ${String(exit.code)} before it listened:\n${text.slice(-2000)}`);
    try {
      const r = await fetch(`${baseURL}/healthz`);
      if (r.ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`startAedes: no /healthz within 30 s:\n${text.slice(-2000)}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return { baseURL, port, logPath, log: () => text, stop };
}
