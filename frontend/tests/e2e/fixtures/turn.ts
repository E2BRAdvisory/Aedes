import { request } from 'node:http';

/**
 * The coturn of the ICE specs, started by the Docker run (see tests/e2e/run-in-docker.sh): a container on a dedicated network
 * with a fixed address, reachable by the browsers of the Playwright container, which the spec stops and starts through the
 * Docker Engine API (the unix socket mounted in the Playwright container).
 *
 *   AEDES_E2E_TURN_URL        e.g. turn:172.31.77.2:3478?transport=udp
 *   AEDES_E2E_TURN_SECRET     coturn static-auth-secret
 *   AEDES_E2E_TURN_CONTAINER  container name (default aedes-e2e-coturn)
 *   AEDES_E2E_DOCKER_SOCK     Docker socket (default /var/run/docker.sock)
 */
export interface TurnFixture {
  url: string;
  secret: string;
  /** Stops the container (its allocations die with it). */
  stop(): Promise<void>;
  /** Starts it again, empty. */
  start(): Promise<void>;
}

/** The fixture, or the reason there is none (the spec skips itself with it). */
export function turnFromEnv(): TurnFixture | string {
  const url = process.env['AEDES_E2E_TURN_URL'] ?? '';
  const secret = process.env['AEDES_E2E_TURN_SECRET'] ?? '';
  if (url === '' || secret === '') return 'set AEDES_E2E_TURN_URL and AEDES_E2E_TURN_SECRET (tests/e2e/run-in-docker.sh does it with a coturn container)';
  const name = process.env['AEDES_E2E_TURN_CONTAINER'] ?? 'aedes-e2e-coturn';
  const socketPath = process.env['AEDES_E2E_DOCKER_SOCK'] ?? '/var/run/docker.sock';
  const post = (action: 'stop' | 'start'): Promise<void> =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath, path: `/containers/${encodeURIComponent(name)}/${action}${action === 'stop' ? '?t=0' : ''}`, method: 'POST' }, (res) => {
        res.resume();
        res.on('end', () => {
          // 204 done, 304 already in that state
          if (res.statusCode === 204 || res.statusCode === 304) resolve();
          else reject(new Error(`docker ${action} ${name}: HTTP ${String(res.statusCode)}`));
        });
      });
      req.on('error', reject);
      req.end();
    });
  return {
    url,
    secret,
    stop: () => post('stop'),
    start: () => post('start'),
  };
}
