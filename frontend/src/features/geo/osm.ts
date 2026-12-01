/**
 * The OpenStreetMap address of a position. Only built for the link the user clicks (nothing is fetched from it, the map is not
 * embedded): the numbers are formatted here, so the URL can only carry digits, a sign and a dot.
 */
export function osmUrl(position: { readonly lat: number; readonly lon: number }): string | null {
  if (!Number.isFinite(position.lat) || !Number.isFinite(position.lon)) return null;
  const lat = position.lat.toFixed(6);
  const lon = position.lon.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
}
