import { useSyncExternalStore } from 'react';

import { getGeo, subscribeGeoEngine, type GeoApi, type GeoSnapshot } from '../../app/services';

/** The geolocation engine of the room visit (the inert one outside a room); the component follows a replacement. */
export function useGeoApi(): GeoApi {
  return useSyncExternalStore(subscribeGeoEngine, getGeo);
}

/** What waits for the local user and what the local user asked. Stable until something changes. */
export function useGeoSnapshot(): GeoSnapshot {
  const api = useGeoApi();
  return useSyncExternalStore(api.subscribe, api.snapshot);
}
