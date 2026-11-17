// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { APP_ROUTES } from './navigation';

describe('route list parity with the Go web package', () => {
  it('APP_ROUTES equals appRoutes of backend/internal/web/spa.go', () => {
    const src = readFileSync(fileURLToPath(new URL('../../../backend/internal/web/spa.go', import.meta.url)), 'utf8');
    const block = /var appRoutes = map\[string\]bool\{([^}]*)\}/.exec(src)?.[1] ?? '';
    const server = [...block.matchAll(/"([^"]+)":/g)].map((m) => m[1]).sort();
    expect([...APP_ROUTES].sort()).toEqual(server);
  });
});

