/** Shared coordinates and distance calculation; app-specific travel estimates stay in each pack. */
export interface LatLng { lat: number; lng: number }
export type Borough = "Manhattan" | "Brooklyn" | "Queens" | "Bronx" | "Staten Island";

const validCoord = (p: LatLng): boolean =>
  Number.isFinite(p.lat) && Number.isFinite(p.lng) && p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180;

export function km(a: LatLng, b: LatLng): number {
  // Impossible coordinates (a provider row with lat 999, a swapped/garbled pair) used to
  // wrap through sin/cos into a plausible finite distance, so nearest-area and radius
  // checks treated the point as somewhere real. Fail closed with NaN instead: every
  // `km(...) <= radius` comparison is then false.
  if (!validCoord(a) || !validCoord(b)) return NaN;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180, dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, x))));
}
