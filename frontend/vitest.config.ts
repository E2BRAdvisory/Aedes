import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}', 'tools/**/*.test.ts'],
    exclude: ['node_modules', 'dist', 'tests/e2e/**'],
    restoreMocks: true,
    unstubGlobals: true,
  },
});
