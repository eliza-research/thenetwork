// Location for slop.date: home zip codes with their centroids, distances in miles, and the
// bucketed distances that are the only distances a member is ever shown.
//
// Privacy rule (research grounding, "location privacy"): the Network stores a zip centroid (or H3
// cells), never an address or a GPS fix, and shows a bucketed distance only. The table is slopPack's
// (packages/engine/src/packs/slop/zips.ts: US Census 2020 ZCTA gazetteer internal points for NYC's
// five boroughs, San Francisco and Greater Los Angeles; source and coverage documented there), so
// the world and the engine always agree. Personas draw their home zip from SIM_HOME_ZIPS (the
// original 53-zip table), which keeps seeded worlds unchanged as the lookup table grows.
import { getCity, type City } from "@thenetwork/core";
import { SIM_HOME_ZIPS, ZIPS as ENGINE_ZIPS } from "@thenetwork/engine/src/packs/slop/zips.ts";

export type SlopCity = City;
export const SLOP_CITIES: readonly SlopCity[] = ["sf", "nyc", "la", "chicago", "miami"];
Object.freeze(SLOP_CITIES);
export const SLOP_DEFAULT_CITIES: readonly SlopCity[] = ["sf", "nyc", "la"];
Object.freeze(SLOP_DEFAULT_CITIES);

export interface ZipInfo { zip: string; city: SlopCity; area: string; lat: number; lon: number }

export const ZIPS: readonly ZipInfo[] = ENGINE_ZIPS.map(z => ({ zip: z.zip, city: z.market as SlopCity, area: z.area, lat: z.lat, lon: z.lon }));
for (const entry of ZIPS) Object.freeze(entry);
Object.freeze(ZIPS);

class ImmutableZipInfo extends Map<string, ZipInfo> {
  constructor(entries: Iterable<readonly [string, ZipInfo]>) {
    super();
    for (const [key, value] of entries) super.set(key, value);
  }
  set(): this {
    throw new TypeError("zipInfo is immutable");
  }
  delete(): boolean {
    throw new TypeError("zipInfo is immutable");
  }
  clear(): void {
    throw new TypeError("zipInfo is immutable");
  }
}

export const zipInfo = new ImmutableZipInfo(ZIPS.map(z => [z.zip, z] as const));
export const zipsIn = (city: SlopCity): ZipInfo[] => {
  const sim = SIM_HOME_ZIPS.map(z => zipInfo.get(z)!).filter(z => z && z.city === city);
  if (sim.length > 0) return sim;
  const all = allZipsIn(city);
  if (all.length > 0) return all;
  const spec = getCity(city);
  return spec ? [{ zip: spec.anchorZip, city, area: spec.neighborhoods[0]?.name ?? spec.name, lat: spec.center.lat, lon: spec.center.lng }] : [];
};
export const allZipsIn = (city: SlopCity): ZipInfo[] => ZIPS.filter(z => z.city === city);
export const CITY_ANCHOR_ZIP: Record<SlopCity, string> = { sf: "94103", nyc: "10003", la: "90026", chicago: "60607", miami: "33131" };
Object.freeze(CITY_ANCHOR_ZIP);

/** Great-circle distance in miles between two zip centroids (Infinity for an unknown zip). */
export function zipMiles(a: string, b: string): number {
  const A = zipInfo.get(a), B = zipInfo.get(b);
  if (!A || !B) return Infinity;
  if (a === b) return 0;
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (B.lat - A.lat) * rad, dLon = (B.lon - A.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(A.lat * rad) * Math.cos(B.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export type DistanceBucket = "under 2 mi" | "2-5 mi" | "5-10 mi" | "10-25 mi" | "25+ mi";
/** The only distance a member is shown. */
export function distanceBucket(miles: number): DistanceBucket {
  return miles < 2 ? "under 2 mi" : miles < 5 ? "2-5 mi" : miles < 10 ? "5-10 mi" : miles < 25 ? "10-25 mi" : "25+ mi";
}
