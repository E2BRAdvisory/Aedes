import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright (Chromium, fake media). The `webServer` runs the real Go binary (through tests/e2e/fixtures/server.mjs: it
 * builds the SPA and the server, and keeps the server log for the fixtures), which serves the embedded SPA and the
 * signaling WebSocket, so E2E specs exercise the production path.
 *
 *   AEDES_E2E_PORT     listen port (default 3100)
 *   AEDES_E2E_BINARY   prebuilt server binary; when unset the SPA and the server are built before each run
 *   AEDES_E2E_REUSE=1  reuse an already running server (local debugging)
 *   AEDES_E2E_HEAVY=1    also run the specs tagged @heavy (6 and 8 browsers: the release checklist runs them); left out by default
 *   AEDES_E2E_VERBOSE=1  echo the server log on the console (it is always kept in a file and attached to failing tests)
 */
const port = Number(process.env['AEDES_E2E_PORT'] ?? 3100);
const baseURL = `http://127.0.0.1:${port}`;
const isCI = process.env['CI'] !== undefined && process.env['CI'] !== '';

const frontendDir = import.meta.dirname;
const e2eConfig = path.join(frontendDir, 'tests/e2e/config.e2e.yaml');

const serverScript = path.join(frontendDir, 'tests/e2e/fixtures/server.mjs');
const command = `node ${serverScript} --config ${e2eConfig} --listen 127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers: isCI ? 2 : '50%',
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // @heavy = CPU-bound mesh cases (6 and 8 browsers), run by the release checklist only
  ...(process.env['AEDES_E2E_HEAVY'] === '1' ? {} : { grepInvert: /@heavy/ }),
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    // a stuck click or navigation fails in seconds with a call log instead of consuming the whole test timeout
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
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
    // cold start: frontend build + Go build + listen
    timeout: 300_000,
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
