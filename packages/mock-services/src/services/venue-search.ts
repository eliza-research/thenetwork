import { resolveCity } from "../../../core/src/cities.ts";
import { strField } from "../http-helpers.ts";

export const invalidGoogleCircle = {
  error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid search circle." },
};

export const invalidYelpCoordinates = {
  error: { code: "VALIDATION_ERROR", description: "Provide a valid latitude and longitude together." },
};

export const unknownYelpVenue = { code: -32602, message: "Venue not found." };

export function yelpVenueQuery(args: Record<string, unknown>) {
  const query = (strField(args, "natural_language_query") || strField(args, "query")).trim().toLowerCase();
  const question = /\band whether (.+) in (.+) is a bar or alcohol-centric\.$/.exec(query);
  const name = (question?.[1] ?? strField(args, "name")).trim().toLowerCase();
  const city = (question?.[2]?.split(",").at(-1) ?? strField(args, "city")).trim().toLowerCase();
  return {
    search: name ? undefined : query,
    matches(label: string, location?: string) {
      if (!name || label.toLowerCase() !== name) return false;
      if (!city) return true;
      return !!location && (resolveCity(location) ?? location.toLowerCase()) === (resolveCity(city) ?? city);
    },
  };
}

function coordinates(latitude: unknown, longitude: unknown) {
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || Math.abs(latitude) > 90) return null;
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

export function googleSearchCircle(region: unknown) {
  if (region === undefined) return undefined;
  if (!region || typeof region !== "object") return null;
  if ("circle" in region && "rectangle" in region) return null;
  if (!("circle" in region)) {
    if (!("rectangle" in region)) return null;
    const { rectangle } = region;
    if (!rectangle || typeof rectangle !== "object") return null;
    const rect = rectangle as { low?: unknown; high?: unknown };
    const low = rect.low && typeof rect.low === "object" ? coordinates((rect.low as { latitude?: unknown }).latitude, (rect.low as { longitude?: unknown }).longitude) : null;
    const high = rect.high && typeof rect.high === "object" ? coordinates((rect.high as { latitude?: unknown }).latitude, (rect.high as { longitude?: unknown }).longitude) : null;
    if (!low || !high || low.latitude > high.latitude) return null;
    return undefined;
  }
  const { circle } = region;
  if (!circle || typeof circle !== "object" || !("center" in circle)) return null;
  const { center } = circle;
  const radius = "radius" in circle ? circle.radius : 0;
  if (!center || typeof center !== "object" || !("latitude" in center) || !("longitude" in center)) return null;
  if (typeof radius !== "number" || !(radius >= 0 && radius <= 50_000)) return null;
  const point = coordinates(center.latitude, center.longitude);
  return point && { ...point, radius };
}

export function yelpSearchParams(params: URLSearchParams) {
  const latitude = params.get("latitude")?.trim();
  const longitude = params.get("longitude")?.trim();
  const center = latitude && longitude ? coordinates(Number(latitude), Number(longitude)) : undefined;
  if (!center && (latitude !== undefined || longitude !== undefined)) return null;
  const radius = Number(params.get("radius"));
  const limit = Number(params.get("limit"));
  const offset = Number(params.get("offset"));
  return {
    center,
    radius: radius > 0 && Number.isFinite(radius) ? Math.min(40_000, radius) : 10_000,
    limit: limit > 0 && Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20,
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
  };
}

export function distanceMeters(center: { latitude: number; longitude: number }, lat: number, lng: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const a = Math.sin(toRad(lat - center.latitude) / 2) ** 2
    + Math.cos(toRad(center.latitude)) * Math.cos(toRad(lat)) * Math.sin(toRad(lng - center.longitude) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}
