import os from 'node:os';
import path from 'node:path';

/**
 * Where the E2E server writes its log. It lives outside `test-results/` on purpose: Playwright clears the output
 * directory at the start of a run, which may happen after the web server has started.
 *
 * @param {number} port listen port of the E2E server
 * @returns {string} absolute path of the log file
 */
export function serverLogPath(port) {
  return path.join(os.tmpdir(), `aedes-e2e-${String(port)}`, 'server.log');
}
