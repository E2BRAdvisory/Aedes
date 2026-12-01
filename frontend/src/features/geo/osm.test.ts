import { describe, expect, it } from 'vitest';

import { osmUrl } from './osm';

describe('osmUrl', () => {
  it('builds the OpenStreetMap address with six decimals: a marker and the map centred on it', () => {
    expect(osmUrl({ lat: 45.5, lon: 9.1 })).toBe('https://www.openstreetmap.org/?mlat=45.500000&mlon=9.100000#map=16/45.500000/9.100000');
    expect(osmUrl({ lat: -33.8688, lon: -151.2093 })).toBe('https://www.openstreetmap.org/?mlat=-33.868800&mlon=-151.209300#map=16/-33.868800/-151.209300');
    expect(osmUrl({ lat: 0, lon: 0 })).toContain('mlat=0.000000&mlon=0.000000');
  });

  it('the URL can only carry digits, a sign and a dot after the fixed address (the numbers are formatted here)', () => {
    const url = osmUrl({ lat: 1e-7, lon: 123.456789123 }) as string;
    expect(url.startsWith('https://www.openstreetmap.org/?mlat=')).toBe(true);
    expect(url.replace('https://www.openstreetmap.org/?mlat=', '').replace(/[0-9.\-&=#/]|mlon|map/g, '')).toBe('');
  });

  it('there is no URL for a coordinate that is not a finite number', () => {
    expect(osmUrl({ lat: Number.NaN, lon: 1 })).toBeNull();
    expect(osmUrl({ lat: 1, lon: Number.POSITIVE_INFINITY })).toBeNull();
  });
});
