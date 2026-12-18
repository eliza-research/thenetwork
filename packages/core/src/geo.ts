/** Shared coordinates and distance calculation; app-specific travel estimates stay in each pack. */
export interface LatLng { lat: number; lng: number }
export type Borough = "Manhattan" | "Brooklyn" | "Queens" | "Bronx" | "Staten Island";

const onEarth = (p: LatLng): boolean =>
  Number.isFinite(p.lat) && Number.isFinite(p.lng) && p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180;

/** Haversine distance in km, or NaN when either point is not a place on Earth:
 *  a corrupt latitude of 200 or a longitude of 999 otherwise wraps through the
 *  trig and reads back as a plausible-looking distance. */
export function km(a: LatLng, b: LatLng): number {
  if (!onEarth(a) || !onEarth(b)) return NaN;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180, dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, x))));
}
