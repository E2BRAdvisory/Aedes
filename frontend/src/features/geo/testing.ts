/** A geolocation API under the test's control (not imported by production code). */
import { act } from '@testing-library/react';
import { vi, type Mock } from 'vitest';

import { setGeo, type GeoAnswer, type GeoApi, type GeoRequestResult, type GeoSnapshot } from '../../app/services';

export type FakeGeo = {
  api: GeoApi;
  set(snapshot: GeoSnapshot): void;
  request: Mock<(peerId: string) => Promise<GeoRequestResult>>;
  allow: Mock<(id: string) => Promise<GeoAnswer>>;
  decline: Mock<(id: string) => Promise<GeoAnswer>>;
  dismiss: Mock<(id: string) => void>;
};

export function installFakeGeo(): FakeGeo {
  let snap: GeoSnapshot = { incoming: [], outgoing: [] };
  const listeners = new Set<() => void>();
  const request = vi.fn<(peerId: string) => Promise<GeoRequestResult>>(() => Promise.resolve({ ok: true, requestId: 'r1' }));
  const allow = vi.fn<(id: string) => Promise<GeoAnswer>>(() => Promise.resolve({ ok: true, sent: 'grant' }));
  const decline = vi.fn<(id: string) => Promise<GeoAnswer>>(() => Promise.resolve({ ok: true, sent: 'deny', reason: 'denied' }));
  const dismiss = vi.fn<(id: string) => void>(() => undefined);
  const api: GeoApi = {
    active: true,
    snapshot: () => snap,
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    request,
    allow,
    decline,
    dismiss,
  };
  setGeo(api);
  return {
    api,
    request,
    allow,
    decline,
    dismiss,
    set: (next) => {
      snap = next;
      act(() => {
        for (const l of [...listeners]) l();
      });
    },
  };
}
