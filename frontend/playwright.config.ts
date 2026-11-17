import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright (Chromium, fake media). The `webServer` runs the real Go binary, which serves the embedded SPA
 * (`yarn build` first) and the signaling WebSocket, so E2E specs exercise the production path.
 *
 *   AEDES_E2E_PORT     listen port (default 3100)
 *   AEDES_E2E_BINARY   prebuilt server binary; when unset the config uses `go run ./cmd/server`
 *   AEDES_E2E_REUSE=1  reuse an already running server (local debugging)
 */
const port = Number(process.env['AEDES_E2E_PORT'] ?? 3100);
const baseURL = `http://127.0.0.1:${port}`;
const isCI = process.env['CI'] !== undefined && process.env['CI'] !== '';

const frontendDir = import.meta.dirname;
const backendDir = path.resolve(frontendDir, '../backend');
const e2eConfig = path.join(frontendDir, 'tests/e2e/config.e2e.yaml');

const binary = process.env['AEDES_E2E_BINARY'];
const serverArgs = `--config ${e2eConfig} --listen 127.0.0.1:${port}`;
const command = binary === undefined || binary === '' ? `go -C ${backendDir} run ./cmd/server ${serverArgs}` : `${binary} ${serverArgs}`;

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers: isCI ? 2 : '50%',
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    trace: 'retain-on-failure',
    video: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        permissions: ['camera', 'microphone'],
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            // keep ICE candidates as plain IPs: headless runs have no mDNS resolver between contexts
            '--disable-features=WebRtcHideLocalIpsWithMdns',
          ],
        },
      },
    },
  ],
  webServer: {
    command,
    url: `${baseURL}/healthz`,
    reuseExistingServer: process.env['AEDES_E2E_REUSE'] === '1',
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      // Test-only secret generated per run: nothing secret lives in the repository.
      AEDES_AUTH_SECRET: randomBytes(32).toString('hex'),
      // Same origin as the pages under test: the server checks Origin against its public URL (02 section 1.2).
      AEDES_SERVER_PUBLIC_URL: baseURL,
    },
  },
});
