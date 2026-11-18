import { afterEach, describe, expect, it, vi } from 'vitest';

import * as services from './services';
import { getNoiseSuppression, registerNoiseSuppression, setNoiseSuppression } from './services';

describe('services: noise suppression (P5-T17)', () => {
  afterEach(() => {
    registerNoiseSuppression(null);
  });

  it('does not re-export the NoiseSuppressor value (the wiring imports it from core)', () => {
    expect('NoiseSuppressor' in services).toBe(false);
  });

  it('is inert until a service is registered', async () => {
    await expect(setNoiseSuppression(true)).resolves.toBeUndefined();
    await expect(getNoiseSuppression().applyJoinDefault(true)).resolves.toBeUndefined();
  });

  it('routes the toggle to the registered service and returns the previous one', async () => {
    const service = { setEnabled: vi.fn(() => Promise.resolve()), applyJoinDefault: vi.fn(() => Promise.resolve()) };
    const previous = registerNoiseSuppression(service);
    await setNoiseSuppression(false);
    expect(service.setEnabled).toHaveBeenCalledWith(false);
    expect(registerNoiseSuppression(null)).toBe(service);
    expect(previous).toBeDefined();
  });
});
