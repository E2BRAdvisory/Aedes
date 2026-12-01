// Starts the real Aedes server for the Playwright run (the `webServer` command of playwright.config.ts).
//
//   node tests/e2e/fixtures/server.mjs --config <file> --listen <addr:port>
//
// Unless AEDES_E2E_BINARY points at a prebuilt binary, it builds the SPA (esbuild copies the bundle into the Go embed
// directory) and the server, so a run always exercises the current sources. The server output goes to the console and to
// the file of `serverLogPath(port)`, from which the fixtures attach it to a failing test (the console only with
// AEDES_E2E_VERBOSE=1: one line per HTTP request would drown the test report). SIGTERM/SIGINT are forwarded
// to the server, which shuts down gracefully.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';

import { serverLogPath } from './serverPaths.mjs';

const frontendDir = path.resolve(import.meta.dirname, '../../..');
const backendDir = path.resolve(frontendDir, '../backend');

/** @param {string} flag @returns {string} */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (value === undefined) throw new Error(`server.mjs: missing ${flag}`);
  return value;
}

const config = arg('--config');
const listen = arg('--listen');
const port = Number(listen.slice(listen.lastIndexOf(':') + 1));

const logFile = serverLogPath(port);
mkdirSync(path.dirname(logFile), { recursive: true });
const log = createWriteStream(logFile, { flags: 'w' });

/** @param {string} cmd @param {string[]} args @param {string} cwd */
function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`server.mjs: ${cmd} ${args.join(' ')} failed (${String(r.status ?? r.signal)})`);
}

let binary = process.env['AEDES_E2E_BINARY'] ?? '';
if (binary === '') {
  run(process.execPath, ['build.mjs', 'build'], frontendDir);
  binary = path.join(path.dirname(logFile), 'aedes');
  run('go', ['-C', backendDir, 'build', '-o', binary, './cmd/server'], backendDir);
}

const verbose = process.env['AEDES_E2E_VERBOSE'] === '1';
const child = spawn(binary, ['--config', config, '--listen', listen], { stdio: ['ignore', 'pipe', 'pipe'] });
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (/** @type {Buffer} */ chunk) => {
    log.write(chunk);
    if (verbose) process.stdout.write(chunk);
  });
}
for (const sig of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
  process.on(sig, () => {
    child.kill('SIGTERM');
  });
}
child.on('exit', (code, signal) => {
  log.end(`\n[server.mjs] server exited code=${String(code)} signal=${String(signal)}\n`, () => {
    process.exit(code ?? (signal === null ? 0 : 1));
  });
});
